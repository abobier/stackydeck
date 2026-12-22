import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Eye,
  EyeOff,
  LayoutDashboard,
  Layers,
  Box,
  Globe,
  LogOut,
  KeyRound,
  X,
} from 'lucide-react';
import { apiRequest } from './api';
import { useI18n } from './i18n';
import type { AuthStatus } from './types';
import Dashboard from './pages/Dashboard';
import Stacks from './pages/Stacks';
import Containers from './pages/Containers';
import Proxy from './pages/Proxy';

type Page = 'dashboard' | 'stacks' | 'containers' | 'proxy';

function PasswordInput({
  value,
  onChange,
  placeholder,
  required = true,
  autoComplete,
  className = 'w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 pr-10 text-sm text-white focus:border-sky-500 focus:outline-none',
}: {
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  placeholder?: string;
  required?: boolean;
  autoComplete?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  const label = visible ? t('shell.auth.hidePassword') : t('shell.auth.showPassword');
  return (
    <div className="relative">
      <input
        required={required}
        type={visible ? 'text' : 'password'}
        autoComplete={autoComplete}
        placeholder={placeholder}
        value={value}
        onChange={onChange}
        className={className}
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={label}
        title={label}
        className="absolute inset-y-0 right-0 flex items-center px-3 text-slate-400 hover:text-slate-200"
      >
        {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
      </button>
    </div>
  );
}

function LangToggle() {
  const { locale, setLocale, t } = useI18n();
  return (
    <div
      className="inline-flex rounded-md border border-slate-700/80 bg-slate-950/70 p-0.5 text-[11px] font-semibold"
      title={t('shell.lang.switchTo')}
    >
      <button
        type="button"
        onClick={() => setLocale('en')}
        className={`rounded px-1.5 py-0.5 transition ${
          locale === 'en' ? 'bg-sky-500/25 text-sky-300' : 'text-slate-400 hover:text-slate-200'
        }`}
      >
        EN
      </button>
      <button
        type="button"
        onClick={() => setLocale('fr')}
        className={`rounded px-1.5 py-0.5 transition ${
          locale === 'fr' ? 'bg-sky-500/25 text-sky-300' : 'text-slate-400 hover:text-slate-200'
        }`}
      >
        FR
      </button>
    </div>
  );
}

export default function App() {
  const { t } = useI18n();
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [page, setPage] = useState<Page>('dashboard');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [authErr, setAuthErr] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [showPwdModal, setShowPwdModal] = useState(false);
  const [curPwd, setCurPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [pwdMsg, setPwdMsg] = useState<string | null>(null);

  const checkAuth = async () => {
    try {
      const s = await apiRequest<AuthStatus>('/api/auth/status');
      setAuth(s);
      if (s.default_username) {
        setUsername((prev) => prev || s.default_username || '');
      }
    } catch {
      setAuth({ initialized: false, authenticated: false, username: null });
    }
  };

  useEffect(() => {
    checkAuth();
  }, []);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!auth) return;
    setSubmitting(true);
    setAuthErr(null);
    const endpoint = auth.initialized ? '/api/auth/login' : '/api/auth/setup';
    try {
      await apiRequest(endpoint, {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      setPassword('');
      await checkAuth();
    } catch (err: any) {
      setAuthErr(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogout = async () => {
    await apiRequest('/api/auth/logout', { method: 'POST' }).catch(() => {});
    await checkAuth();
  };

  const handlePasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdMsg(null);
    try {
      await apiRequest('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ current_password: curPwd, new_password: newPwd }),
      });
      setCurPwd('');
      setNewPwd('');
      setPwdMsg(t('shell.auth.passwordUpdated'));
      await checkAuth();
    } catch (err: any) {
      setPwdMsg(err.message);
    }
  };

  if (!auth) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-slate-400">
        {t('shell.loading')}
      </div>
    );
  }

  if (!auth.authenticated) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 p-4">
        <form
          onSubmit={handleAuthSubmit}
          className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900/90 p-6 shadow-2xl"
        >
          <div className="mb-6 flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <img src="/favicon.svg" alt="VpsDeck" className="h-10 w-10 rounded-xl shadow-lg" />
              <div>
                <h1 className="text-lg font-bold text-white">VpsDeck</h1>
                <p className="text-xs text-slate-400">
                  {auth.initialized
                    ? t('shell.auth.loginSubtitle')
                    : t('shell.auth.setupSubtitle')}
                </p>
              </div>
            </div>
            <LangToggle />
          </div>

          {authErr && (
            <div className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-300">
              {authErr}
            </div>
          )}

          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-xs text-slate-400">
                {t('shell.auth.username')}
              </label>
              <input
                required
                autoComplete="username"
                placeholder={t('shell.auth.usernamePlaceholder')}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">
                {auth.initialized ? t('shell.auth.password') : t('shell.auth.passwordMin')}
              </label>
              <PasswordInput
                autoComplete={auth.initialized ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="mt-5 w-full rounded-lg bg-sky-600 py-2.5 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {auth.initialized ? t('shell.auth.signIn') : t('shell.auth.initialize')}
          </button>
        </form>
      </div>
    );
  }

  const navItems: { id: Page; label: string; icon: React.ReactNode }[] = [
    { id: 'dashboard', label: t('shell.nav.dashboard'), icon: <LayoutDashboard className="h-4 w-4" /> },
    { id: 'stacks', label: t('shell.nav.stacks'), icon: <Layers className="h-4 w-4" /> },
    { id: 'containers', label: t('shell.nav.containers'), icon: <Box className="h-4 w-4" /> },
    { id: 'proxy', label: t('shell.nav.proxy'), icon: <Globe className="h-4 w-4" /> },
  ];

  return (
    <div className="flex min-h-screen flex-col bg-slate-950 md:flex-row">
      {/* Sidebar */}
      <aside className="flex w-full flex-col border-b border-slate-800 bg-slate-900/60 md:w-60 md:border-b-0 md:border-r">
        <div className="flex items-center justify-between gap-2.5 border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <img src="/favicon.svg" alt="VpsDeck" className="h-8 w-8 rounded-lg" />
            <div>
              <div className="text-sm font-bold text-white">VpsDeck</div>
              <div className="text-[11px] text-slate-400">{t('shell.subtitle')}</div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 md:hidden">
            <LangToggle />
            <button
              onClick={() => {
                setPwdMsg(null);
                setShowPwdModal(true);
              }}
              title={t('shell.auth.changePassword')}
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
            >
              <KeyRound className="h-4 w-4" />
            </button>
            <button
              onClick={handleLogout}
              title={t('shell.auth.logout')}
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-rose-400"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>

        <nav className="flex flex-1 flex-row gap-1 overflow-x-auto p-3 md:flex-col">
          {navItems.map((item) => (
            <button
              key={item.id}
              onClick={() => setPage(item.id)}
              className={`flex items-center gap-2.5 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition ${
                page === item.id
                  ? 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/30'
                  : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
              }`}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </nav>

        <div className="hidden flex-col gap-2.5 border-t border-slate-800 px-4 py-3 text-xs text-slate-400 md:flex">
          <div className="flex items-center justify-between">
            <span className="truncate font-medium text-slate-300">{auth.username}</span>
            <div className="flex gap-1.5">
              <button
                onClick={() => {
                  setPwdMsg(null);
                  setShowPwdModal(true);
                }}
                title={t('shell.auth.changePassword')}
                className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <KeyRound className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={handleLogout}
                title={t('shell.auth.logout')}
                className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-rose-400"
              >
                <LogOut className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <div className="flex items-center justify-end">
            <LangToggle />
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 overflow-y-auto p-4 md:p-6">
        <div className="mx-auto max-w-7xl space-y-4">
          {auth.must_change_password && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
              <div className="flex items-center gap-2.5">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span>{t('shell.auth.defaultPasswordBanner')}</span>
              </div>
              <button
                onClick={() => {
                  setPwdMsg(null);
                  setShowPwdModal(true);
                }}
                className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
              >
                {t('shell.auth.changePassword')}
              </button>
            </div>
          )}
          {page === 'dashboard' && <Dashboard />}
          {page === 'stacks' && <Stacks />}
          {page === 'containers' && <Containers />}
          {page === 'proxy' && <Proxy />}
        </div>
      </main>

      {/* Change Password Modal */}
      {showPwdModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={handlePasswordChange}
            className="w-full max-w-sm rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">
                {t('shell.auth.changePassword')}
              </h3>
              <button
                type="button"
                onClick={() => setShowPwdModal(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {pwdMsg && (
              <div className="mb-3 rounded-lg bg-slate-800 p-2 text-xs text-sky-300">
                {pwdMsg}
              </div>
            )}
            <div className="space-y-3">
              <PasswordInput
                autoComplete="current-password"
                placeholder={t('shell.auth.currentPassword')}
                value={curPwd}
                onChange={(e) => setCurPwd(e.target.value)}
              />
              <PasswordInput
                autoComplete="new-password"
                placeholder={t('shell.auth.newPassword')}
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
              />
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowPwdModal(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300"
              >
                {t('common.close')}
              </button>
              <button
                type="submit"
                className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500"
              >
                {t('common.update')}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
