import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { de } from './de';
import { en, type TranslationKey } from './en';
import { es } from './es';
import { fr } from './fr';
import { it } from './it';

export type Locale = 'en' | 'fr' | 'es' | 'it' | 'de';

export interface SupportedLocaleMeta {
  code: Locale;
  shortLabel: string;
  nativeName: string;
  dateLocale: string;
  tooltipKey: TranslationKey;
}

export const SUPPORTED_LOCALES: SupportedLocaleMeta[] = [
  { code: 'en', shortLabel: 'EN', nativeName: 'English', dateLocale: 'en-GB', tooltipKey: 'tooltip.langEn' },
  { code: 'fr', shortLabel: 'FR', nativeName: 'Français', dateLocale: 'fr-BE', tooltipKey: 'tooltip.langFr' },
  { code: 'es', shortLabel: 'ES', nativeName: 'Español', dateLocale: 'es-ES', tooltipKey: 'tooltip.langEs' },
  { code: 'it', shortLabel: 'IT', nativeName: 'Italiano', dateLocale: 'it-IT', tooltipKey: 'tooltip.langIt' },
  { code: 'de', shortLabel: 'DE', nativeName: 'Deutsch', dateLocale: 'de-DE', tooltipKey: 'tooltip.langDe' },
];

export function getDateLocale(locale: Locale): string {
  return SUPPORTED_LOCALES.find((l) => l.code === locale)?.dateLocale ?? 'en-GB';
}

const STORAGE_KEY = 'stackydeck_locale';

const DICTIONARIES: Record<Locale, Record<TranslationKey, string>> = {
  en,
  fr,
  es,
  it,
  de,
};

function isLocale(val: string | null): val is Locale {
  return val === 'en' || val === 'fr' || val === 'es' || val === 'it' || val === 'de';
}

function detectInitialLocale(): Locale {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (isLocale(stored)) return stored;
    const nav = navigator.language?.toLowerCase() ?? '';
    if (nav.startsWith('fr')) return 'fr';
    if (nav.startsWith('es')) return 'es';
    if (nav.startsWith('it')) return 'it';
    if (nav.startsWith('de')) return 'de';
  } catch {
    // ignore storage/navigator errors
  }
  return 'en';
}

interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(detectInitialLocale);

  useEffect(() => {
    document.documentElement.lang = locale;
    try {
      window.localStorage.setItem(STORAGE_KEY, locale);
    } catch {
      // ignore storage errors
    }
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
  }, []);

  const t = useCallback(
    (key: TranslationKey, vars?: Record<string, string | number>) => {
      let template = DICTIONARIES[locale][key] ?? DICTIONARIES.en[key] ?? key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) {
          template = template.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
        }
      }
      return template;
    },
    [locale]
  );

  return (
    <I18nContext.Provider value={{ locale, setLocale, t }}>
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used within I18nProvider');
  }
  return ctx;
}
