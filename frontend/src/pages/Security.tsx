import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Flame,
  Plus,
  RefreshCw,
  Settings as SettingsIcon,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import { apiRequest } from '../api';
import {
  BulkActionBar,
  BulkConfirmModal,
  SelectAllCheckbox,
} from '../components/BulkActionBar';
import LoadingSpinner from '../components/LoadingSpinner';
import { useI18n } from '../i18n';
import type { Fail2banLiveJail, SecurityLiveConfig, SecurityStats, UfwNumberedRule } from '../types';

interface RuleForm {
  action: 'allow' | 'deny' | 'reject' | 'limit';
  direction: 'in' | 'out';
  port: string;
  proto: 'any' | 'tcp' | 'udp';
  source: string;
  comment: string;
  insert_first: boolean;
}

const EMPTY_RULE_FORM: RuleForm = {
  action: 'allow',
  direction: 'in',
  port: '',
  proto: 'tcp',
  source: '',
  comment: '',
  insert_first: false,
};

interface JailForm {
  enabled: boolean;
  maxretry: number;
  findtime: string;
  bantime: string;
  ignoreip: string;
}

function buildRulePreview(form: RuleForm): string {
  const parts: string[] = ['ufw'];
  if (form.insert_first) {
    parts.push('insert', '1');
  }
  parts.push(form.action, form.direction);
  parts.push('from', form.source.trim() || 'any');
  parts.push('to', 'any');
  if (form.port.trim()) {
    parts.push('port', form.port.trim());
  }
  if (form.proto !== 'any') {
    parts.push('proto', form.proto);
  }
  if (form.comment.trim()) {
    parts.push('comment', `'${form.comment.trim()}'`);
  }
  return parts.join(' ');
}

function ruleActionBadgeClass(action: string): string {
  const upper = action.toUpperCase();
  if (upper.startsWith('ALLOW')) {
    return 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30';
  }
  if (upper.startsWith('LIMIT')) {
    return 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30';
  }
  return 'bg-rose-500/15 text-rose-300 ring-1 ring-rose-500/30';
}

export default function Security({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<'fail2ban' | 'firewall'>('fail2ban');
  const [config, setConfig] = useState<SecurityLiveConfig | null>(null);
  const [stats, setStats] = useState<SecurityStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Firewall default policies form
  const [defIncoming, setDefIncoming] = useState('deny');
  const [defOutgoing, setDefOutgoing] = useState('allow');
  const [defRouted, setDefRouted] = useState('deny');
  const [defLogLevel, setDefLogLevel] = useState('low');

  // Modals
  const [editingJail, setEditingJail] = useState<Fail2banLiveJail | null>(null);
  const [jailForm, setJailForm] = useState<JailForm>({
    enabled: true,
    maxretry: 10,
    findtime: '10m',
    bantime: '1h',
    ignoreip: '',
  });
  const [showBanModal, setShowBanModal] = useState(false);
  const [banJail, setBanJail] = useState('stackydeck-proxy');
  const [banIp, setBanIp] = useState('');
  const [showRuleModal, setShowRuleModal] = useState(false);
  const [ruleForm, setRuleForm] = useState<RuleForm>(EMPTY_RULE_FORM);

  const [selectedBanKeys, setSelectedBanKeys] = useState<Set<string>>(new Set());
  const [confirmBulkUnban, setConfirmBulkUnban] = useState<{ jail: string; ip: string }[] | null>(
    null
  );
  const [selectedRuleNums, setSelectedRuleNums] = useState<Set<number>>(new Set());
  const [confirmBulkRulesDelete, setConfirmBulkRulesDelete] = useState<UfwNumberedRule[] | null>(
    null
  );

  useEffect(() => {
    setSelectedBanKeys((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set<string>();
      for (const j of config?.fail2ban.jails ?? []) {
        for (const ip of j.banned_ips) valid.add(`${j.name}::${ip}`);
      }
      let changed = false;
      const next = new Set<string>();
      for (const k of prev) {
        if (valid.has(k)) next.add(k);
        else changed = true;
      }
      return changed ? next : prev;
    });
    setSelectedRuleNums((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set((config?.firewall.rules ?? []).map((r) => r.num));
      let changed = false;
      const next = new Set<number>();
      for (const n of prev) {
        if (valid.has(n)) next.add(n);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [config]);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [cfg, st] = await Promise.all([
        apiRequest<SecurityLiveConfig>('/api/security/config', { cache: 'no-store' }),
        apiRequest<SecurityStats>('/api/security/stats?force=true', { cache: 'no-store' }).catch(
          () => null
        ),
      ]);
      setConfig(cfg);
      setStats(st);
      if (cfg.firewall?.default_policies) {
        setDefIncoming((cfg.firewall.default_policies.incoming || 'DENY').toLowerCase());
        setDefOutgoing((cfg.firewall.default_policies.outgoing || 'ALLOW').toLowerCase());
        setDefRouted((cfg.firewall.default_policies.routed || 'DENY').toLowerCase());
      }
      if (cfg.firewall?.log_level) {
        setDefLogLevel(cfg.firewall.log_level.toLowerCase());
      }
      if (cfg.fail2ban.jails.length > 0 && !cfg.fail2ban.jails.some((j) => j.name === banJail)) {
        setBanJail(cfg.fail2ban.jails[0].name);
      }
    } catch (e: any) {
      setFeedback({ type: 'err', text: e?.message || String(e) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const readOnly = config ? !config.management_enabled : false;
  const hostUnavailable = config ? !config.host_exec_available : false;
  const actionsDisabled = busy || readOnly || hostUnavailable;

  const bannedEntries: { jail: string; ip: string }[] = [];
  for (const j of config?.fail2ban.jails ?? []) {
    for (const ip of j.banned_ips) {
      bannedEntries.push({ jail: j.name, ip });
    }
  }

  const selectedBans = bannedEntries.filter((e) => selectedBanKeys.has(`${e.jail}::${e.ip}`));
  const allBansSelected =
    bannedEntries.length > 0 && selectedBans.length === bannedEntries.length;
  const someBansSelected = selectedBans.length > 0 && selectedBans.length < bannedEntries.length;

  const fwRules = config?.firewall.rules ?? [];
  const selectedRules = fwRules.filter((r) => selectedRuleNums.has(r.num));
  const allRulesSelected = fwRules.length > 0 && selectedRules.length === fwRules.length;
  const someRulesSelected = selectedRules.length > 0 && selectedRules.length < fwRules.length;

  const toggleBan = (key: string) => {
    setSelectedBanKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllBans = () => {
    if (allBansSelected) setSelectedBanKeys(new Set());
    else setSelectedBanKeys(new Set(bannedEntries.map((e) => `${e.jail}::${e.ip}`)));
  };

  const toggleRule = (num: number) => {
    setSelectedRuleNums((prev) => {
      const next = new Set(prev);
      if (next.has(num)) next.delete(num);
      else next.add(num);
      return next;
    });
  };

  const toggleAllRules = () => {
    if (allRulesSelected) setSelectedRuleNums(new Set());
    else setSelectedRuleNums(new Set(fwRules.map((r) => r.num)));
  };

  const handleConfirmBulkUnban = async () => {
    if (!confirmBulkUnban || confirmBulkUnban.length === 0) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ ok: boolean; unbanned: number; errors: string[] }>(
        '/api/security/fail2ban/unban-bulk',
        {
          method: 'POST',
          body: JSON.stringify({ items: confirmBulkUnban }),
        }
      );
      const base = t('security.f2b.bulk.unbannedOk', { count: res.unbanned });
      setFeedback({
        type: res.errors.length > 0 ? 'err' : 'ok',
        text: res.errors.length > 0 ? `${base}\n${res.errors.join('\n')}` : base,
      });
      setSelectedBanKeys(new Set());
      setConfirmBulkUnban(null);
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmBulkRulesDelete = async () => {
    if (!confirmBulkRulesDelete || confirmBulkRulesDelete.length === 0) return;
    const hasProtected = confirmBulkRulesDelete.some((r) => r.is_protected);
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ ok: boolean; deleted: number[]; errors: string[] }>(
        '/api/security/firewall/rules/bulk-delete',
        {
          method: 'POST',
          body: JSON.stringify({
            nums: confirmBulkRulesDelete.map((r) => r.num),
            force: hasProtected,
          }),
        }
      );
      const base = t('security.fw.bulk.deletedOk', { count: res.deleted.length });
      setFeedback({
        type: res.errors.length > 0 ? 'err' : 'ok',
        text: res.errors.length > 0 ? `${base}\n${res.errors.join('\n')}` : base,
      });
      setSelectedRuleNums(new Set());
      setConfirmBulkRulesDelete(null);
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const openEditJail = (j: Fail2banLiveJail) => {
    setEditingJail(j);
    setJailForm({
      enabled: j.enabled,
      maxretry: j.maxretry ?? config?.defaults.f2b_maxretry ?? 10,
      findtime: j.findtime || config?.defaults.f2b_findtime || '10m',
      bantime: j.bantime || config?.defaults.f2b_bantime || '1h',
      ignoreip:
        j.ignoreip.length > 0
          ? j.ignoreip.join(' ')
          : config?.defaults.f2b_ignoreip || '',
    });
  };

  const handleSaveJail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingJail) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/security/fail2ban/jails/${encodeURIComponent(editingJail.name)}`, {
        method: 'PUT',
        body: JSON.stringify({
          enabled: jailForm.enabled,
          maxretry: Number(jailForm.maxretry),
          findtime: jailForm.findtime.trim(),
          bantime: jailForm.bantime.trim(),
          ignoreip: jailForm.ignoreip.trim(),
        }),
      });
      setEditingJail(null);
      setFeedback({
        type: 'ok',
        text: t('security.f2b.jailSaved', { name: editingJail.name }),
      });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleBanSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/security/fail2ban/ban', {
        method: 'POST',
        body: JSON.stringify({ jail: banJail, ip: banIp.trim() }),
      });
      setFeedback({
        type: 'ok',
        text: t('security.f2b.bannedOk', { ip: banIp.trim(), jail: banJail }),
      });
      setShowBanModal(false);
      setBanIp('');
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleUnban = async (jail: string, ip: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/security/fail2ban/unban', {
        method: 'POST',
        body: JSON.stringify({ jail, ip }),
      });
      setFeedback({ type: 'ok', text: t('security.f2b.unbannedOk', { ip, jail }) });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleReloadF2b = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/security/fail2ban/reload', { method: 'POST' });
      setFeedback({ type: 'ok', text: t('security.f2b.reloaded') });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSetupProxyJail = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/security/fail2ban/setup-proxy-jail', { method: 'POST' });
      setFeedback({ type: 'ok', text: t('security.f2b.proxyJailReady') });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const hasSshAllowRule = (config?.firewall.rules ?? []).some(
    (r) =>
      r.action.toUpperCase().startsWith('ALLOW') &&
      (r.to.toLowerCase().includes('22') || r.to.toLowerCase().includes('ssh'))
  );

  const handleToggleFirewall = async () => {
    if (!config) return;
    const next = !config.firewall.enabled;
    const msg = next
      ? hasSshAllowRule
        ? t('security.fw.confirmEnable')
        : t('security.fw.confirmEnableNoSsh')
      : t('security.fw.confirmDisable');
    if (!window.confirm(msg)) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/security/firewall/toggle', {
        method: 'POST',
        body: JSON.stringify({ enabled: next }),
      });
      setFeedback({
        type: 'ok',
        text: next ? t('security.fw.enabledOk') : t('security.fw.disabledOk'),
      });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveDefaults = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/security/firewall/defaults', {
        method: 'PUT',
        body: JSON.stringify({
          incoming: defIncoming,
          outgoing: defOutgoing,
          routed: defRouted,
          log_level: defLogLevel,
        }),
      });
      setFeedback({ type: 'ok', text: t('security.fw.defaultsSaved') });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/security/firewall/rules', {
        method: 'POST',
        body: JSON.stringify({
          action: ruleForm.action,
          direction: ruleForm.direction,
          port: ruleForm.port.trim(),
          proto: ruleForm.proto,
          source: ruleForm.source.trim(),
          comment: ruleForm.comment.trim(),
          insert_first: ruleForm.insert_first,
        }),
      });
      setShowRuleModal(false);
      setRuleForm(EMPTY_RULE_FORM);
      setFeedback({ type: 'ok', text: t('security.fw.ruleAdded') });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRule = async (r: UfwNumberedRule) => {
    if (r.is_protected) {
      if (!window.confirm(t('security.fw.confirmDeleteProtected', { num: r.num, to: r.to }))) {
        return;
      }
      if (!window.confirm(t('security.fw.confirmDeleteProtectedFinal', { to: r.to }))) {
        return;
      }
    } else if (!window.confirm(t('security.fw.confirmDelete', { num: r.num, to: r.to }))) {
      return;
    }

    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(
        `/api/security/firewall/rules/${r.num}${r.is_protected ? '?force=true' : ''}`,
        { method: 'DELETE' }
      );
      setFeedback({ type: 'ok', text: t('security.fw.ruleDeleted', { num: r.num }) });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleReloadFirewall = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/security/firewall/reload', { method: 'POST' });
      setFeedback({ type: 'ok', text: t('security.fw.reloaded') });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleQuickBlockIp = (ip: string) => {
    setRuleForm({
      action: 'deny',
      direction: 'in',
      port: '',
      proto: 'any',
      source: ip,
      comment: 'Blocked from StackyDeck',
      insert_first: true,
    });
    setShowRuleModal(true);
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
            <Shield className="h-5 w-5 text-violet-400" />
            {t('security.title')}
          </h2>
          <p className="text-xs text-slate-400">{t('security.subtitle')}</p>
        </div>
        <button
          type="button"
          disabled={loading || busy}
          title={t('security.tooltip.refresh')}
          onClick={loadAll}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          {t('common.refresh')}
        </button>
      </div>

      {/* Read-only banner */}
      {readOnly && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-100">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
            <span>{t('security.readOnlyBanner')}</span>
          </div>
          {onOpenSettings && (
            <button
              type="button"
              title={t('security.tooltip.openSettings')}
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
            >
              <SettingsIcon className="h-3.5 w-3.5" />
              {t('shell.nav.settings')}
            </button>
          )}
        </div>
      )}

      {/* Host execution unavailable notice */}
      {config && !config.host_exec_available && config.error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
          <div className="font-semibold">{t('security.hostExecUnavailable')}</div>
          <div className="mt-1 font-mono text-[11px] opacity-90">{config.error}</div>
        </div>
      )}

      {/* Feedback banner */}
      {feedback && (
        <div
          className={`flex items-start justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs ${
            feedback.type === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
          }`}
        >
          <span className="whitespace-pre-wrap">{feedback.text}</span>
          <button
            type="button"
            title={t('common.close')}
            onClick={() => setFeedback(null)}
            className="shrink-0 opacity-70 hover:opacity-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Tabs */}
      <div role="tablist" className="flex gap-1 overflow-x-auto border-b border-slate-800">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'fail2ban'}
          title={t('security.tabs.tooltip.fail2ban')}
          onClick={() => setActiveTab('fail2ban')}
          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
            activeTab === 'fail2ban'
              ? 'border-violet-400 text-violet-300'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <ShieldAlert className="h-3.5 w-3.5" />
          {t('security.tabs.fail2ban')}
          <span className="rounded-full bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
            {bannedEntries.length}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'firewall'}
          title={t('security.tabs.tooltip.firewall')}
          onClick={() => setActiveTab('firewall')}
          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition ${
            activeTab === 'firewall'
              ? 'border-amber-400 text-amber-300'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <Flame className="h-3.5 w-3.5" />
          {t('security.tabs.firewall')}
          <span
            className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
              config?.firewall.enabled
                ? 'bg-emerald-500/20 text-emerald-300'
                : 'bg-slate-800 text-slate-400'
            }`}
          >
            {config?.firewall.rules.length ?? 0}
          </span>
        </button>
      </div>

      {loading && !config ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70">
          <LoadingSpinner />
        </div>
      ) : activeTab === 'fail2ban' ? (
        <div className="space-y-4">
          {/* Fail2ban action bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/70 p-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium ${
                  config?.fail2ban.running
                    ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30'
                    : 'bg-slate-800 text-slate-400'
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    config?.fail2ban.running ? 'bg-emerald-400' : 'bg-slate-500'
                  }`}
                />
                {config?.fail2ban.running
                  ? t('dashboard.security.active')
                  : t('dashboard.security.inactive')}
              </span>
              {config?.proxy_jail_configured && (
                <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/15 px-2.5 py-1 text-[11px] font-medium text-violet-300 ring-1 ring-violet-500/30">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  stackydeck-proxy
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={actionsDisabled}
                title={t('security.f2b.tooltip.reload')}
                onClick={handleReloadF2b}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t('security.f2b.reloadBtn')}
              </button>
              <button
                type="button"
                disabled={actionsDisabled}
                title={t('security.f2b.tooltip.setupProxyJail')}
                onClick={handleSetupProxyJail}
                className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/30 bg-violet-500/10 px-3 py-1.5 text-xs font-medium text-violet-300 hover:bg-violet-500/20 disabled:opacity-50"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {t('security.f2b.setupProxyJailBtn')}
              </button>
              <button
                type="button"
                disabled={actionsDisabled || (config?.fail2ban.jails.length ?? 0) === 0}
                title={t('security.f2b.tooltip.banIp')}
                onClick={() => setShowBanModal(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50"
              >
                <Ban className="h-3.5 w-3.5" />
                {t('security.f2b.banIpBtn')}
              </button>
            </div>
          </div>

          {/* Setup banner if proxy jail or nginx log dir missing */}
          {config && (!config.proxy_jail_configured || !config.nginx_log_mounted) && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-100">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
              <span>
                {!config.nginx_log_mounted
                  ? t('proxy.fail2ban.mountReminder')
                  : t('security.f2b.proxyJailMissingHint')}
              </span>
            </div>
          )}

          {/* KPI cards */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
              <div className="text-[11px] text-slate-400">
                {t('dashboard.security.f2b.currentlyBanned')}
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-rose-400">
                {bannedEntries.length || stats?.fail2ban.currently_banned || 0}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
              <div className="text-[11px] text-slate-400">
                {t('dashboard.security.f2b.bans24h')}
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-amber-300">
                {stats?.fail2ban.bans_24h ?? 0}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
              <div className="text-[11px] text-slate-400">
                {t('dashboard.security.f2b.failed24h')}
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-sky-300">
                {stats?.fail2ban.failed_24h ?? 0}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
              <div className="text-[11px] text-slate-400">
                {t('dashboard.security.f2b.totalBanned')}
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-slate-200">
                {stats?.fail2ban.total_banned ?? 0}
              </div>
            </div>
          </div>

          {/* Active jails */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/70">
            <div className="border-b border-slate-800 px-4 py-3 text-xs font-semibold uppercase tracking-wide text-slate-300">
              {t('security.f2b.jailsTitle')} ({config?.fail2ban.jails.length ?? 0})
            </div>
            {(config?.fail2ban.jails.length ?? 0) === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                {t('security.f2b.noJails')}
              </div>
            ) : (
              <>
                <div className="divide-y divide-slate-800/70 lg:hidden">
                  {config?.fail2ban.jails.map((j) => (
                    <div key={j.name} className="space-y-2 p-3.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-white">{j.name}</span>
                        <button
                          type="button"
                          disabled={actionsDisabled}
                          title={t('security.f2b.tooltip.editJail')}
                          onClick={() => openEditJail(j)}
                          className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                        >
                          <Sliders className="h-3 w-3" />
                          {t('security.f2b.configureBtn')}
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-3 font-mono text-[11px] text-slate-300">
                        <span>
                          {t('security.f2b.colFailed')}:{' '}
                          <strong className="text-sky-300">{j.currently_failed}</strong>
                        </span>
                        <span>
                          {t('security.f2b.colBanned')}:{' '}
                          <strong className="text-rose-400">{j.currently_banned}</strong>
                        </span>
                        <span>
                          {t('security.f2b.colTotal')}: {j.total_banned}
                        </span>
                      </div>
                      <div className="font-mono text-[11px] text-slate-400">
                        maxretry={j.maxretry ?? '—'} • findtime={j.findtime ?? '—'} • bantime=
                        {j.bantime ?? '—'}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="hidden overflow-x-auto lg:block">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-800 uppercase text-slate-400">
                      <tr>
                        <th className="px-4 py-2.5">{t('security.f2b.colJail')}</th>
                        <th className="px-4 py-2.5">{t('security.f2b.colFailed')}</th>
                        <th className="px-4 py-2.5">{t('security.f2b.colBanned')}</th>
                        <th className="px-4 py-2.5">{t('security.f2b.colTotal')}</th>
                        <th className="px-4 py-2.5">{t('security.f2b.colLimits')}</th>
                        <th className="px-4 py-2.5">{t('security.f2b.colIgnoreIp')}</th>
                        <th className="px-4 py-2.5 text-right">{t('proxy.colActions')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {config?.fail2ban.jails.map((j) => (
                        <tr key={j.name} className="hover:bg-slate-800/40">
                          <td className="px-4 py-2.5 font-mono font-semibold text-white">
                            {j.name}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-sky-300">
                            {j.currently_failed}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-rose-400">
                            {j.currently_banned}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-slate-300">
                            {j.total_banned}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-slate-300">
                            {j.maxretry ?? '—'} / {j.findtime ?? '—'} / {j.bantime ?? '—'}
                          </td>
                          <td className="max-w-xs truncate px-4 py-2.5 font-mono text-[11px] text-slate-400">
                            {j.ignoreip.join(', ') || '—'}
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            <button
                              type="button"
                              disabled={actionsDisabled}
                              title={t('security.f2b.tooltip.editJail')}
                              onClick={() => openEditJail(j)}
                              className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                            >
                              <Sliders className="h-3 w-3" />
                              {t('security.f2b.configureBtn')}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Active Banned IPs */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/70">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-3 text-xs font-semibold uppercase tracking-wide text-slate-300">
              <div className="flex items-center gap-2.5">
                {!readOnly && !hostUnavailable && bannedEntries.length > 0 && (
                  <SelectAllCheckbox
                    checked={allBansSelected}
                    indeterminate={someBansSelected}
                    disabled={actionsDisabled}
                    title={t('bulk.selectAll')}
                    ariaLabel={t('bulk.selectAll')}
                    onChange={toggleAllBans}
                  />
                )}
                <span>
                  {t('security.f2b.bannedIpsTitle')} ({bannedEntries.length})
                </span>
              </div>
            </div>
            {!readOnly && !hostUnavailable && selectedBans.length > 0 && (
              <div className="border-b border-slate-800 p-3">
                <BulkActionBar
                  count={selectedBans.length}
                  busy={actionsDisabled}
                  onClear={() => setSelectedBanKeys(new Set())}
                >
                  <button
                    type="button"
                    disabled={actionsDisabled}
                    title={t('security.f2b.bulk.tooltip.unban')}
                    onClick={() => setConfirmBulkUnban(selectedBans)}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    <Unlock className="h-3.5 w-3.5" />
                    {t('security.f2b.bulk.unbanBtn')}
                  </button>
                </BulkActionBar>
              </div>
            )}
            {bannedEntries.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                {t('security.f2b.noBannedIps')}
              </div>
            ) : (
              <div className="divide-y divide-slate-800/70">
                {bannedEntries.map((item) => {
                  const key = `${item.jail}::${item.ip}`;
                  const isSelected = selectedBanKeys.has(key);
                  return (
                  <div
                    key={`${item.jail}-${item.ip}`}
                    className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs ${
                      isSelected ? 'bg-sky-500/10' : ''
                    }`}
                  >
                    <div className="flex items-center gap-2 font-mono">
                      {!readOnly && !hostUnavailable && (
                        <input
                          type="checkbox"
                          checked={isSelected}
                          disabled={actionsDisabled}
                          title={t('bulk.selectItem', { name: `${item.ip} (${item.jail})` })}
                          aria-label={t('bulk.selectItem', { name: `${item.ip} (${item.jail})` })}
                          onChange={() => toggleBan(key)}
                          className="h-4 w-4 shrink-0 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                        />
                      )}
                      <span className="font-semibold text-rose-300">{item.ip}</span>
                      <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300">
                        {item.jail}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      title={t('security.f2b.tooltip.unbanIp')}
                      onClick={() => handleUnban(item.jail, item.ip)}
                      className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                    >
                      <Unlock className="h-3 w-3" />
                      {t('security.f2b.unbanBtn')}
                    </button>
                  </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Recent Fail2ban events */}
          {stats && stats.fail2ban.recent_bans.length > 0 && (
            <div className="rounded-xl border border-slate-800 bg-slate-900/70">
              <div className="border-b border-slate-800 px-4 py-3 text-xs font-semibold uppercase tracking-wide text-slate-300">
                {t('dashboard.security.f2b.recentBans')}
              </div>
              <div className="divide-y divide-slate-800/70 text-xs">
                {stats.fail2ban.recent_bans.slice(0, 10).map((ev, idx) => (
                  <div
                    key={`${ev.ip}-${ev.ts}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-2"
                  >
                    <div className="flex items-center gap-2 font-mono">
                      <span className="text-rose-300">{ev.ip}</span>
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                        {ev.jail}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] text-slate-500">{ev.ts}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {/* Firewall action bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/70 p-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium ${
                  config?.firewall.enabled
                    ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30'
                    : 'bg-slate-800 text-slate-400'
                }`}
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                {config?.firewall.enabled
                  ? t('dashboard.security.active')
                  : t('dashboard.security.inactive')}
              </span>
              {config?.firewall.log_level && (
                <span className="rounded-full bg-slate-800 px-2.5 py-1 text-[11px] text-slate-300">
                  {t('dashboard.security.fw.logLevel', { level: config.firewall.log_level })}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={actionsDisabled}
                title={
                  config?.firewall.enabled
                    ? t('security.fw.tooltip.disable')
                    : t('security.fw.tooltip.enable')
                }
                onClick={handleToggleFirewall}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${
                  config?.firewall.enabled
                    ? 'border border-amber-500/30 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
                    : 'bg-emerald-600 text-white hover:bg-emerald-500'
                }`}
              >
                <Flame className="h-3.5 w-3.5" />
                {config?.firewall.enabled
                  ? t('security.fw.disableBtn')
                  : t('security.fw.enableBtn')}
              </button>
              <button
                type="button"
                disabled={actionsDisabled}
                title={t('security.fw.tooltip.reload')}
                onClick={handleReloadFirewall}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t('security.fw.reloadBtn')}
              </button>
              <button
                type="button"
                disabled={actionsDisabled}
                title={t('security.fw.tooltip.addRule')}
                onClick={() => {
                  setRuleForm(EMPTY_RULE_FORM);
                  setShowRuleModal(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                {t('security.fw.addRuleBtn')}
              </button>
            </div>
          </div>

          {/* Default policies & log level */}
          <form
            onSubmit={handleSaveDefaults}
            className="grid grid-cols-1 items-end gap-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4 sm:grid-cols-2 lg:grid-cols-5"
          >
            <div>
              <label className="mb-1 block text-xs text-slate-400">
                {t('security.fw.policyIncoming')}
              </label>
              <select
                value={defIncoming}
                onChange={(e) => setDefIncoming(e.target.value)}
                disabled={actionsDisabled}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
              >
                <option value="deny">DENY</option>
                <option value="reject">REJECT</option>
                <option value="allow">ALLOW</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">
                {t('security.fw.policyOutgoing')}
              </label>
              <select
                value={defOutgoing}
                onChange={(e) => setDefOutgoing(e.target.value)}
                disabled={actionsDisabled}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
              >
                <option value="allow">ALLOW</option>
                <option value="deny">DENY</option>
                <option value="reject">REJECT</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">
                {t('security.fw.policyRouted')}
              </label>
              <select
                value={defRouted}
                onChange={(e) => setDefRouted(e.target.value)}
                disabled={actionsDisabled}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
              >
                <option value="deny">DENY</option>
                <option value="allow">ALLOW</option>
                <option value="reject">REJECT</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">
                {t('security.fw.logLevelLabel')}
              </label>
              <select
                value={defLogLevel}
                onChange={(e) => setDefLogLevel(e.target.value)}
                disabled={actionsDisabled}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
              >
                <option value="off">off</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
                <option value="full">full</option>
              </select>
            </div>
            <button
              type="submit"
              disabled={actionsDisabled}
              title={t('security.fw.tooltip.applyDefaults')}
              className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {t('security.fw.applyDefaultsBtn')}
            </button>
          </form>

          {/* Numbered rules */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/70">
            <div className="border-b border-slate-800 px-4 py-3 text-xs font-semibold uppercase tracking-wide text-slate-300">
              {t('security.fw.rulesTitle')} ({config?.firewall.rules.length ?? 0})
            </div>
            {!readOnly && !hostUnavailable && selectedRules.length > 0 && (
              <div className="border-b border-slate-800 p-3">
                <BulkActionBar
                  count={selectedRules.length}
                  busy={actionsDisabled}
                  onClear={() => setSelectedRuleNums(new Set())}
                >
                  <button
                    type="button"
                    disabled={actionsDisabled}
                    title={t('bulk.tooltip.delete')}
                    onClick={() => setConfirmBulkRulesDelete(selectedRules)}
                    className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {t('bulk.action.delete')}
                  </button>
                </BulkActionBar>
              </div>
            )}
            {(config?.firewall.rules.length ?? 0) === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                {t('security.fw.noRules')}
              </div>
            ) : (
              <>
                <div className="divide-y divide-slate-800/70 lg:hidden">
                  {!readOnly && !hostUnavailable && (
                    <div className="flex items-center gap-2 px-3.5 py-2 text-xs text-slate-300">
                      <SelectAllCheckbox
                        checked={allRulesSelected}
                        indeterminate={someRulesSelected}
                        disabled={actionsDisabled}
                        title={t('bulk.selectAll')}
                        ariaLabel={t('bulk.selectAll')}
                        onChange={toggleAllRules}
                      />
                      <span>{t('bulk.selectAll')}</span>
                    </div>
                  )}
                  {config?.firewall.rules.map((r) => {
                    const isSelected = selectedRuleNums.has(r.num);
                    return (
                    <div
                      key={r.num}
                      className={`space-y-2 p-3.5 text-xs ${isSelected ? 'bg-sky-500/10' : ''}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {!readOnly && !hostUnavailable && (
                            <input
                              type="checkbox"
                              checked={isSelected}
                              disabled={actionsDisabled}
                              title={t('bulk.selectItem', { name: `#${r.num} ${r.to}` })}
                              aria-label={t('bulk.selectItem', { name: `#${r.num} ${r.to}` })}
                              onChange={() => toggleRule(r.num)}
                              className="h-4 w-4 shrink-0 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                            />
                          )}
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                            #{r.num}
                          </span>
                          <span className="font-mono font-semibold text-white">{r.to}</span>
                          {r.is_protected && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-300 ring-1 ring-amber-500/30">
                              <Shield className="h-2.5 w-2.5" />
                              {t('security.fw.protectedBadge')}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={actionsDisabled}
                          title={t('security.fw.tooltip.deleteRule')}
                          onClick={() => handleDeleteRule(r)}
                          className="rounded-md bg-rose-600/20 p-1.5 text-rose-400 hover:bg-rose-600/30 disabled:opacity-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${ruleActionBadgeClass(
                            r.action
                          )}`}
                        >
                          {r.action}
                        </span>
                        <span className="font-mono text-[11px] text-slate-300">{r.from}</span>
                        {r.comment && (
                          <span className="text-[11px] text-slate-400">• {r.comment}</span>
                        )}
                      </div>
                    </div>
                    );
                  })}
                </div>
                <div className="hidden overflow-x-auto lg:block">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-800 uppercase text-slate-400">
                      <tr>
                        {!readOnly && !hostUnavailable && (
                          <th className="w-10 px-4 py-2.5">
                            <SelectAllCheckbox
                              checked={allRulesSelected}
                              indeterminate={someRulesSelected}
                              disabled={actionsDisabled || fwRules.length === 0}
                              title={t('bulk.selectAll')}
                              ariaLabel={t('bulk.selectAll')}
                              onChange={toggleAllRules}
                            />
                          </th>
                        )}
                        <th className="px-4 py-2.5">#</th>
                        <th className="px-4 py-2.5">{t('security.fw.colTo')}</th>
                        <th className="px-4 py-2.5">{t('security.fw.colAction')}</th>
                        <th className="px-4 py-2.5">{t('security.fw.colFrom')}</th>
                        <th className="px-4 py-2.5">{t('security.fw.colComment')}</th>
                        <th className="px-4 py-2.5 text-right">{t('proxy.colActions')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {config?.firewall.rules.map((r) => {
                        const isSelected = selectedRuleNums.has(r.num);
                        return (
                        <tr
                          key={r.num}
                          className={isSelected ? 'bg-sky-500/10 hover:bg-sky-500/15' : 'hover:bg-slate-800/40'}
                        >
                          {!readOnly && !hostUnavailable && (
                            <td className="w-10 px-4 py-2.5">
                              <input
                                type="checkbox"
                                checked={isSelected}
                                disabled={actionsDisabled}
                                title={t('bulk.selectItem', { name: `#${r.num} ${r.to}` })}
                                aria-label={t('bulk.selectItem', { name: `#${r.num} ${r.to}` })}
                                onChange={() => toggleRule(r.num)}
                                className="h-4 w-4 cursor-pointer rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                              />
                            </td>
                          )}
                          <td className="px-4 py-2.5 font-mono text-slate-400">{r.num}</td>
                          <td className="px-4 py-2.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono font-semibold text-white">{r.to}</span>
                              {r.is_protected && (
                                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-300 ring-1 ring-amber-500/30">
                                  <Shield className="h-2.5 w-2.5" />
                                  {t('security.fw.protectedBadge')}
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-2.5">
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${ruleActionBadgeClass(
                                r.action
                              )}`}
                            >
                              {r.action}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 font-mono text-slate-300">{r.from}</td>
                          <td className="px-4 py-2.5 text-slate-400">{r.comment || '—'}</td>
                          <td className="px-4 py-2.5 text-right">
                            <button
                              type="button"
                              disabled={actionsDisabled}
                              title={t('security.fw.tooltip.deleteRule')}
                              onClick={() => handleDeleteRule(r)}
                              className="rounded-md bg-rose-600/20 p-1.5 text-rose-400 hover:bg-rose-600/30 disabled:opacity-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Top blocked IPs with quick block action */}
          {stats && stats.firewall.top_ips.length > 0 && (
            <div className="rounded-xl border border-slate-800 bg-slate-900/70">
              <div className="border-b border-slate-800 px-4 py-3 text-xs font-semibold uppercase tracking-wide text-slate-300">
                {t('dashboard.security.fw.topIps')}
              </div>
              <div className="divide-y divide-slate-800/70">
                {stats.firewall.top_ips.map((entry) => (
                  <div
                    key={entry.ip}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs"
                  >
                    <div className="flex items-center gap-3 font-mono">
                      <span className="text-amber-300">{entry.ip}</span>
                      <span className="text-slate-400">({entry.count})</span>
                    </div>
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      title={t('security.fw.tooltip.quickBlockIp')}
                      onClick={() => handleQuickBlockIp(entry.ip)}
                      className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                    >
                      <Ban className="h-3 w-3" />
                      {t('security.fw.quickBlockBtn')}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Edit Fail2ban Jail Modal */}
      {editingJail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4">
          <form
            onSubmit={handleSaveJail}
            className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3.5 sm:px-5">
              <h3 className="text-base font-semibold text-white">
                {t('security.f2b.editJailTitle', { name: editingJail.name })}
              </h3>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setEditingJail(null)}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs sm:p-5">
              <label className="flex items-center gap-2 text-slate-200">
                <input
                  type="checkbox"
                  checked={jailForm.enabled}
                  onChange={(e) => setJailForm({ ...jailForm, enabled: e.target.checked })}
                />
                {t('security.f2b.jailEnabled')}
              </label>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-slate-400">maxretry</label>
                  <input
                    required
                    type="number"
                    min={1}
                    max={1000}
                    value={jailForm.maxretry}
                    onChange={(e) => setJailForm({ ...jailForm, maxretry: Number(e.target.value) })}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">findtime</label>
                  <input
                    required
                    value={jailForm.findtime}
                    onChange={(e) => setJailForm({ ...jailForm, findtime: e.target.value })}
                    placeholder="10m"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">bantime</label>
                  <input
                    required
                    value={jailForm.bantime}
                    onChange={(e) => setJailForm({ ...jailForm, bantime: e.target.value })}
                    placeholder="1h"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-slate-400">
                  {t('security.f2b.ignoreIpLabel')}
                </label>
                <textarea
                  rows={2}
                  value={jailForm.ignoreip}
                  onChange={(e) => setJailForm({ ...jailForm, ignoreip: e.target.value })}
                  placeholder="127.0.0.1/8 ::1 172.16.0.0/12"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 font-mono text-xs text-white"
                />
              </div>
            </div>
            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">
              <button
                type="button"
                title={t('common.cancel')}
                onClick={() => setEditingJail(null)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                title={t('common.save')}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {t('common.save')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Ban IP Modal */}
      {showBanModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4">
          <form
            onSubmit={handleBanSubmit}
            className="flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3.5 sm:px-5">
              <h3 className="text-base font-semibold text-white">{t('security.f2b.banIpBtn')}</h3>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setShowBanModal(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs sm:p-5">
              <div>
                <label className="mb-1 block text-slate-400">{t('security.f2b.colJail')}</label>
                <select
                  value={banJail}
                  onChange={(e) => setBanJail(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                >
                  {(config?.fail2ban.jails ?? []).map((j) => (
                    <option key={j.name} value={j.name}>
                      {j.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-slate-400">{t('security.f2b.ipLabel')}</label>
                <input
                  required
                  value={banIp}
                  onChange={(e) => setBanIp(e.target.value)}
                  placeholder="203.0.113.10"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white"
                />
              </div>
            </div>
            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">
              <button
                type="button"
                title={t('common.cancel')}
                onClick={() => setShowBanModal(false)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                title={t('security.f2b.banIpBtn')}
                className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50"
              >
                {t('security.f2b.banIpBtn')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Add UFW Rule Modal */}
      {showRuleModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4">
          <form
            onSubmit={handleAddRule}
            className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-3.5 sm:px-5">
              <h3 className="text-base font-semibold text-white">{t('security.fw.addRuleTitle')}</h3>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setShowRuleModal(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs sm:p-5">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-slate-400">{t('security.fw.colAction')}</label>
                  <select
                    value={ruleForm.action}
                    onChange={(e) => {
                      const nextAction = e.target.value as RuleForm['action'];
                      const shouldInsertFirst =
                        (nextAction === 'deny' || nextAction === 'reject') &&
                        ruleForm.source.trim().length > 0;
                      setRuleForm({
                        ...ruleForm,
                        action: nextAction,
                        insert_first: shouldInsertFirst ? true : ruleForm.insert_first,
                      });
                    }}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                  >
                    <option value="allow">ALLOW</option>
                    <option value="deny">DENY</option>
                    <option value="reject">REJECT</option>
                    <option value="limit">LIMIT</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">{t('security.fw.directionLabel')}</label>
                  <select
                    value={ruleForm.direction}
                    onChange={(e) =>
                      setRuleForm({ ...ruleForm, direction: e.target.value as 'in' | 'out' })
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                  >
                    <option value="in">IN</option>
                    <option value="out">OUT</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-slate-400">{t('security.fw.portLabel')}</label>
                  <input
                    value={ruleForm.port}
                    onChange={(e) => setRuleForm({ ...ruleForm, port: e.target.value })}
                    placeholder="8080 or 8000:8100"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">{t('security.fw.protoLabel')}</label>
                  <select
                    value={ruleForm.proto}
                    onChange={(e) =>
                      setRuleForm({
                        ...ruleForm,
                        proto: e.target.value as RuleForm['proto'],
                      })
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                  >
                    <option value="tcp">TCP</option>
                    <option value="udp">UDP</option>
                    <option value="any">ANY</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="mb-1 block text-slate-400">{t('security.fw.sourceLabel')}</label>
                <input
                  value={ruleForm.source}
                  onChange={(e) => setRuleForm({ ...ruleForm, source: e.target.value })}
                  placeholder="Anywhere or 203.0.113.0/24"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-400">{t('security.fw.colComment')}</label>
                <input
                  value={ruleForm.comment}
                  onChange={(e) => setRuleForm({ ...ruleForm, comment: e.target.value })}
                  placeholder="Web app"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
              <label className="flex items-center gap-2 text-slate-300">
                <input
                  type="checkbox"
                  checked={ruleForm.insert_first}
                  onChange={(e) => setRuleForm({ ...ruleForm, insert_first: e.target.checked })}
                />
                {t('security.fw.insertFirstLabel')}
              </label>
              <div>
                <div className="mb-1 text-[11px] text-slate-400">
                  {t('security.fw.previewLabel')}
                </div>
                <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-2.5 font-mono text-[11px] text-sky-300">
                  {buildRulePreview(ruleForm)}
                </pre>
              </div>
            </div>
            <div className="flex shrink-0 justify-end gap-2 border-t border-slate-800 px-4 py-3 sm:px-5">
              <button
                type="button"
                title={t('common.cancel')}
                onClick={() => setShowRuleModal(false)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                title={t('security.fw.addRuleBtn')}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                {t('security.fw.addRuleBtn')}
              </button>
            </div>
          </form>
        </div>
      )}
      {confirmBulkUnban && (
        <BulkConfirmModal
          title={t('security.f2b.bulk.unbanTitle', { count: confirmBulkUnban.length })}
          description={t('security.f2b.bulk.unbanDesc', { count: confirmBulkUnban.length })}
          items={confirmBulkUnban.map((i) => `${i.ip} (${i.jail})`)}
          confirmLabel={t('security.f2b.bulk.unbanConfirm', { count: confirmBulkUnban.length })}
          confirmVariant="primary"
          busy={busy}
          onConfirm={handleConfirmBulkUnban}
          onClose={() => setConfirmBulkUnban(null)}
        />
      )}

      {confirmBulkRulesDelete && (
        <BulkConfirmModal
          title={t('security.fw.bulk.deleteTitle', { count: confirmBulkRulesDelete.length })}
          description={t('security.fw.bulk.deleteDesc', { count: confirmBulkRulesDelete.length })}
          warning={
            confirmBulkRulesDelete.some((r) => r.is_protected)
              ? t('security.fw.bulk.deleteProtectedWarn')
              : undefined
          }
          items={confirmBulkRulesDelete.map((r) => `#${r.num} — ${r.action} ${r.to} (${r.from})`)}
          confirmLabel={t('security.fw.bulk.deleteConfirm', {
            count: confirmBulkRulesDelete.length,
          })}
          confirmVariant="danger"
          busy={busy}
          onConfirm={handleConfirmBulkRulesDelete}
          onClose={() => setConfirmBulkRulesDelete(null)}
        />
      )}
    </div>
  );
}
