/**
 * Localization Service
 * 
 * Handles country-to-language mapping, translation management,
 * and brand asset injection for enterprise email campaigns.
 */

export const COUNTRY_LANGUAGE_MAP: Record<string, string> = {
  // Latin America - Portuguese
  "BR": "pt_BR",
  
  // Latin America - Spanish
  "MX": "es",
  "AR": "es",
  "CO": "es",
  "CL": "es",
  "PE": "es",
  "VE": "es",
  "EC": "es",
  "GT": "es",
  "CU": "es",
  "BO": "es",
  "DO": "es",
  "HN": "es",
  "PY": "es",
  "SV": "es",
  "NI": "es",
  "CR": "es",
  "PA": "es",
  "UY": "es",
  "ES": "es",
  
  // German-speaking
  "DE": "de",
  "AT": "de",
  "CH": "de",
  
  // French-speaking
  "FR": "fr",
  "BE": "fr",
  "CA": "fr",
  
  // Eastern Europe
  "UA": "uk",
  "RU": "ru",
  "PL": "pl",
  "CZ": "cs",
  "SK": "sk",
  "RO": "ro",
  "BG": "bg",
  "HR": "hr",
  "HU": "hu",
  "RS": "sr",
  "LT": "lt",
  "LV": "lv",
  "EE": "et",
  
  // Nordic
  "SE": "sv",
  "NO": "no",
  "DK": "da",
  "FI": "fi",
  
  // Asia
  "JP": "ja",
  "CN": "zh",
  "KR": "ko",
  "TH": "th",
  "VN": "vi",
  "ID": "id",
  "MY": "ms",
  "PH": "tl",
  
  // Other
  "IT": "it",
  "PT": "pt",
  "NL": "nl",
  "TR": "tr",
  "GR": "el",
  "IL": "he",
  "SA": "ar",
  "AE": "ar",
  "EG": "ar",
  "IN": "hi",
  
  // English-speaking (fallback)
  "US": "en",
  "GB": "en",
  "AU": "en",
  "NZ": "en",
  "IE": "en",
  "ZA": "en",
};

const COUNTRY_NAME_TO_ISO: Record<string, string> = {
  "BRAZIL": "BR",
  "MEXICO": "MX",
  "ARGENTINA": "AR",
  "COLOMBIA": "CO",
  "CHILE": "CL",
  "PERU": "PE",
  "VENEZUELA": "VE",
  "ECUADOR": "EC",
  "GUATEMALA": "GT",
  "CUBA": "CU",
  "BOLIVIA": "BO",
  "DOMINICAN REPUBLIC": "DO",
  "HONDURAS": "HN",
  "PARAGUAY": "PY",
  "EL SALVADOR": "SV",
  "NICARAGUA": "NI",
  "COSTA RICA": "CR",
  "PANAMA": "PA",
  "URUGUAY": "UY",
  "SPAIN": "ES",
  "GERMANY": "DE",
  "AUSTRIA": "AT",
  "SWITZERLAND": "CH",
  "FRANCE": "FR",
  "BELGIUM": "BE",
  "CANADA": "CA",
  "UKRAINE": "UA",
  "RUSSIA": "RU",
  "RUSSIAN FEDERATION": "RU",
  "POLAND": "PL",
  "CZECH REPUBLIC": "CZ",
  "CZECHIA": "CZ",
  "SLOVAKIA": "SK",
  "ROMANIA": "RO",
  "BULGARIA": "BG",
  "CROATIA": "HR",
  "HUNGARY": "HU",
  "SERBIA": "RS",
  "LITHUANIA": "LT",
  "LATVIA": "LV",
  "ESTONIA": "EE",
  "SWEDEN": "SE",
  "NORWAY": "NO",
  "DENMARK": "DK",
  "FINLAND": "FI",
  "JAPAN": "JP",
  "CHINA": "CN",
  "SOUTH KOREA": "KR",
  "KOREA": "KR",
  "THAILAND": "TH",
  "VIETNAM": "VN",
  "INDONESIA": "ID",
  "MALAYSIA": "MY",
  "PHILIPPINES": "PH",
  "ITALY": "IT",
  "PORTUGAL": "PT",
  "NETHERLANDS": "NL",
  "TURKEY": "TR",
  "GREECE": "GR",
  "ISRAEL": "IL",
  "SAUDI ARABIA": "SA",
  "UNITED ARAB EMIRATES": "AE",
  "EGYPT": "EG",
  "INDIA": "IN",
  "UNITED STATES": "US",
  "UNITED KINGDOM": "GB",
  "GREAT BRITAIN": "GB",
  "AUSTRALIA": "AU",
  "NEW ZEALAND": "NZ",
  "IRELAND": "IE",
  "SOUTH AFRICA": "ZA",
  "TUNISIA": "TN",
  "MOROCCO": "MA",
  "SLOVENIA": "SI",
  "ICELAND": "IS",
  "MALTA": "MT",
  "CYPRUS": "CY",
  "LUXEMBOURG": "LU",
};

function normalizeCountryCode(country: string): string {
  const upper = country.toUpperCase().trim();
  if (upper.length === 2) return upper;
  return COUNTRY_NAME_TO_ISO[upper] || upper;
}

/**
 * Get language code from country code
 * Falls back to default or 'en' if country not mapped
 */
export function getLanguageFromCountry(countryCode: string | null | undefined, defaultLang: string = "en"): string {
  if (!countryCode) return defaultLang;
  const isoCode = normalizeCountryCode(countryCode);
  return COUNTRY_LANGUAGE_MAP[isoCode] || defaultLang;
}

/**
 * Normalize language code to standard format
 * Handles variations like "pt-BR", "pt_br", "PT_BR" → "pt_BR"
 */
export function normalizeLanguageCode(lang: string): string {
  if (!lang) return "en";
  const trimmed = lang.trim();
  if (!trimmed) return "en";
  
  // Handle formats like "pt-BR", "pt_br", "PT_BR"
  const parts = trimmed.replace("-", "_").split("_");
  if (parts.length === 2) {
    return `${parts[0].toLowerCase()}_${parts[1].toUpperCase()}`;
  }
  return parts[0].toLowerCase();
}

/**
 * Get the best language for a contact
 * Priority: contact.language > country mapping > brand default > 'en'
 */
export function resolveContactLanguage(
  contactLanguage: string | null | undefined,
  countryCode: string | null | undefined,
  brandDefaultLanguage: string | null | undefined = "en"
): string {
  const defaultLang = brandDefaultLanguage?.trim() || "en";
  
  if (contactLanguage && contactLanguage.trim()) {
    return normalizeLanguageCode(contactLanguage);
  }
  
  if (countryCode && countryCode.trim()) {
    const isoCode = normalizeCountryCode(countryCode);
    const mapped = COUNTRY_LANGUAGE_MAP[isoCode];
    if (mapped) return mapped;
  }
  
  return normalizeLanguageCode(defaultLang);
}

/**
 * Translation storage interface
 */
export interface TranslationSet {
  [key: string]: string;
}

export interface TranslationsConfig {
  [languageCode: string]: TranslationSet;
}

/**
 * Default translations for common email elements
 */
export const DEFAULT_TRANSLATIONS: TranslationsConfig = {
  en: {
    "subject_welcome": "Welcome to {{brand_name}}!",
    "cta_claim_bonus": "Claim Your Bonus",
    "cta_play_now": "Play Now",
    "footer_unsubscribe": "Unsubscribe",
    "footer_privacy": "Privacy Policy",
    "greeting": "Hello {{first_name}}!",
  },
  pt_BR: {
    "subject_welcome": "Bem-vindo ao {{brand_name}}!",
    "cta_claim_bonus": "Resgatar Seu Bônus",
    "cta_play_now": "Jogar Agora",
    "footer_unsubscribe": "Cancelar Inscrição",
    "footer_privacy": "Política de Privacidade",
    "greeting": "Olá {{first_name}}!",
  },
  es: {
    "subject_welcome": "¡Bienvenido a {{brand_name}}!",
    "cta_claim_bonus": "Reclama Tu Bono",
    "cta_play_now": "Jugar Ahora",
    "footer_unsubscribe": "Darse de Baja",
    "footer_privacy": "Política de Privacidad",
    "greeting": "¡Hola {{first_name}}!",
  },
  de: {
    "subject_welcome": "Willkommen bei {{brand_name}}!",
    "cta_claim_bonus": "Bonus Einlösen",
    "cta_play_now": "Jetzt Spielen",
    "footer_unsubscribe": "Abmelden",
    "footer_privacy": "Datenschutzrichtlinie",
    "greeting": "Hallo {{first_name}}!",
  },
  uk: {
    "subject_welcome": "Ласкаво просимо до {{brand_name}}!",
    "cta_claim_bonus": "Отримати Бонус",
    "cta_play_now": "Грати Зараз",
    "footer_unsubscribe": "Відписатися",
    "footer_privacy": "Політика Конфіденційності",
    "greeting": "Привіт {{first_name}}!",
  },
  fr: {
    "subject_welcome": "Bienvenue chez {{brand_name}}!",
    "cta_claim_bonus": "Réclamez Votre Bonus",
    "cta_play_now": "Jouer Maintenant",
    "footer_unsubscribe": "Se Désabonner",
    "footer_privacy": "Politique de Confidentialité",
    "greeting": "Bonjour {{first_name}}!",
  },
};

/**
 * Render translations into template
 * Replaces {{ t.key }} placeholders with translated content
 */
export function renderTranslations(
  html: string,
  language: string,
  customTranslations?: TranslationsConfig
): string {
  const translations = customTranslations || DEFAULT_TRANSLATIONS;
  const langTranslations = translations[language] || translations["en"] || {};
  
  let result = html;
  
  // Replace {{ t.key }} patterns
  // Use `key in langTranslations` check so empty string values are treated as valid replacements
  // (removes the placeholder) instead of leaving raw {{ t.key }} in the output
  result = result.replace(
    /\{\{\s*t\.(\w+)\s*\}\}/g,
    (match, key) => {
      if (key in langTranslations) {
        return langTranslations[key];
      }
      return match;
    }
  );
  
  return result;
}

/**
 * Brand assets interface
 */
export interface BrandAssets {
  heroImage?: string;
  logoUrl?: string;
  primaryColor?: string;
  secondaryColor?: string;
  ctaColor?: string;
  footerLogo?: string;
  brandName?: string;
  ctaUrl?: string;
  unsubscribeUrl?: string;
}

/**
 * Inject brand assets into template
 * Replaces {{ brand.key }} placeholders (handles both {{brand.X}} and {{ brand.X }} formats)
 */
export function injectBrandAssets(
  html: string,
  assets: BrandAssets
): string {
  let result = html;
  
  const assetMap: Record<string, string> = {
    "hero_image": assets.heroImage || "",
    "logo_url": assets.logoUrl || "",
    "primary_color": assets.primaryColor || "#4F46E5",
    "secondary_color": assets.secondaryColor || "#7C3AED",
    "cta_color": assets.ctaColor || "#10B981",
    "button_color": assets.ctaColor || "#10B981",
    "footer_logo": assets.footerLogo || assets.logoUrl || "",
    "brand_name": assets.brandName || "",
    "cta_url": assets.ctaUrl || "",
    "unsubscribe_url": assets.unsubscribeUrl || "",
  };
  
  for (const [assetKey, value] of Object.entries(assetMap)) {
    const pattern = new RegExp(`\\{\\{\\s*brand\\.${assetKey}\\s*\\}\\}`, 'g');
    result = result.replace(pattern, value);
  }
  
  const topLevelMap: Record<string, string> = {
    "brand_name": assets.brandName || "",
  };
  
  for (const [key, value] of Object.entries(topLevelMap)) {
    const pattern = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'g');
    result = result.replace(pattern, value);
  }
  
  return result;
}

/**
 * HTML Component Blocks injection
 * Replaces {{ hero_image }}, {{ promo_code_block }}, {{ footer_logo }}, {{ cta_button }} with full HTML
 */
export interface HtmlComponentContext {
  heroImageUrl?: string;
  logoUrl?: string;
  footerLogoUrl?: string;
  brandName?: string;
  primaryColor?: string;
  secondaryColor?: string;
  ctaColor?: string;
  ctaUrl?: string;
  ctaText?: string;
  promoCode?: string;
  promoCode2?: string;
}

export function injectHtmlComponents(
  html: string,
  ctx: HtmlComponentContext
): string {
  let result = html;
  
  // Build hero image block
  const heroImageBlock = ctx.heroImageUrl
    ? `<img src="${ctx.heroImageUrl}" alt="Hero" style="width: 100%; max-width: 600px; height: auto; display: block; margin: 0 auto;" />`
    : "";
  
  // Build footer logo block
  const footerLogoBlock = (ctx.footerLogoUrl || ctx.logoUrl)
    ? `<img src="${ctx.footerLogoUrl || ctx.logoUrl}" alt="${ctx.brandName || 'Logo'}" style="max-width: 150px; height: auto; display: block; margin: 0 auto;" />`
    : "";
  
  // Build CTA button block
  const ctaUrl = ctx.ctaUrl || "#";
  const ctaText = ctx.ctaText || "Play Now";
  const ctaColor = ctx.ctaColor || "#10B981";
  const ctaButtonBlock = `<a href="${ctaUrl}" style="display: inline-block; background-color: ${ctaColor}; color: #fff; padding: 14px 28px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 16px;">${ctaText}</a>`;
  
  // Build promo code block
  const bgColor = ctx.primaryColor || "#4F46E5";
  const secondaryColor = ctx.secondaryColor || bgColor;
  let promoCodeBlock = "";
  if (ctx.promoCode) {
    promoCodeBlock = `<div style="text-align: center; padding: 20px; background: linear-gradient(135deg, ${bgColor}, ${secondaryColor}); border-radius: 8px; margin: 20px 0;">
      <p style="color: #fff; font-size: 14px; margin: 0 0 10px 0;">Use promo code:</p>
      <p style="color: #fff; font-size: 24px; font-weight: bold; margin: 0; letter-spacing: 2px;">${ctx.promoCode}</p>
    </div>`;
  }
  
  // Build promo code 2 block
  let promoCode2Block = "";
  if (ctx.promoCode2) {
    promoCode2Block = `<div style="text-align: center; padding: 15px; background: linear-gradient(135deg, ${secondaryColor}, ${bgColor}); border-radius: 8px; margin: 15px 0;">
      <p style="color: #fff; font-size: 12px; margin: 0 0 8px 0;">Bonus code:</p>
      <p style="color: #fff; font-size: 20px; font-weight: bold; margin: 0; letter-spacing: 2px;">${ctx.promoCode2}</p>
    </div>`;
  }
  
  // Replace all component placeholders (both spaced and non-spaced versions)
  const componentReplacements: Record<string, string> = {
    "{{hero_image}}": heroImageBlock,
    "{{ hero_image }}": heroImageBlock,
    "{{footer_logo}}": footerLogoBlock,
    "{{ footer_logo }}": footerLogoBlock,
    "{{cta_button}}": ctaButtonBlock,
    "{{ cta_button }}": ctaButtonBlock,
    "{{promo_code_block}}": promoCodeBlock,
    "{{ promo_code_block }}": promoCodeBlock,
    "{{promo_code_2_block}}": promoCode2Block,
    "{{ promo_code_2_block }}": promoCode2Block,
  };
  
  for (const [key, value] of Object.entries(componentReplacements)) {
    result = result.replace(new RegExp(key.replace(/[{}]/g, '\\$&'), 'g'), value);
  }
  
  return result;
}

/**
 * Full template injection engine
 * Combines translations, brand assets, and contact variables
 */
export function injectAllVariables(
  html: string,
  params: {
    language: string;
    brandAssets?: BrandAssets;
    contactVars?: Record<string, string>;
    customTranslations?: TranslationsConfig;
  }
): string {
  let result = html;
  
  // 0. Inject {{ user_language }} with the resolved language code
  const langVars: Record<string, string> = {
    "{{user_language}}": params.language,
    "{{ user_language }}": params.language,
  };
  for (const [key, value] of Object.entries(langVars)) {
    result = result.replace(new RegExp(key.replace(/[{}]/g, '\\$&'), 'g'), value);
  }
  
  // 1. Inject translations
  result = renderTranslations(result, params.language, params.customTranslations);
  
  // 2. Inject brand assets
  if (params.brandAssets) {
    result = injectBrandAssets(result, params.brandAssets);
  }
  
  // 3. Inject contact variables (standard {{var}} format)
  if (params.contactVars) {
    for (const [key, value] of Object.entries(params.contactVars)) {
      result = result.replace(new RegExp(key.replace(/[{}]/g, '\\$&'), 'g'), value);
    }
  }
  
  return result;
}

/**
 * Campaign/Promo context for injection
 */
export interface CampaignContext {
  promoCode?: string;
  promoCode2?: string;
  ctaUrl?: string;
  ctaText?: string;
}

/**
 * Contact context for injection
 */
export interface ContactContext {
  id?: number;
  email: string;
  firstName?: string;
  lastName?: string;
  language?: string;
  country?: string;
  brandId?: number; // For per-brand unsubscribe links
}

/**
 * Brand context with full assets
 */
export interface BrandContext {
  id?: number;
  name: string;
  websiteUrl?: string;
  logoUrl?: string;
  heroImageUrl?: string;
  primaryColor?: string;
  secondaryColor?: string;
  ctaColor?: string;
  footerLogoUrl?: string;
  ctaUrl?: string;
  translations?: TranslationsConfig;
}

/**
 * Universal Injection Engine
 * 
 * Enterprise-grade template rendering engine that handles:
 * - Contact variables ({{email}}, {{first_name}}, etc.)
 * - Brand assets ({{brand.logo_url}}, {{brand.hero_image}}, etc.)
 * - Translations ({{ t.key }}) with language fallback to English
 * - HTML component injection ({{promo_code_block}}, {{footer_logo}}, {{hero_image}})
 * - Promo codes ({{promo_code}}, {{promo_code_2}})
 * - Legacy format support ({{ hero_image }} without brand. prefix)
 */
// Template metadata for hero image fallback
export type TemplateMetadataContext = {
  main_image_url?: string;
  brand_hero_images?: Record<string, string>;
  source_zip?: string;
  imported_at?: string;
};

export class UniversalInjectionEngine {
  private brandContext: BrandContext | null = null;
  private contactContext: ContactContext | null = null;
  private campaignContext: CampaignContext | null = null;
  private customTranslations: TranslationsConfig | null = null;
  private templateMetadata: TemplateMetadataContext | null = null;
  private appDomain: string = "";

  constructor() {}

  /**
   * Set the app domain for generating links
   */
  setAppDomain(domain: string): this {
    this.appDomain = domain;
    return this;
  }

  /**
   * Set brand context for asset injection
   */
  setBrand(brand: BrandContext): this {
    this.brandContext = brand;
    if (brand.translations) {
      this.customTranslations = brand.translations;
    }
    return this;
  }

  /**
   * Set contact context for personalization
   */
  setContact(contact: ContactContext): this {
    this.contactContext = contact;
    return this;
  }

  /**
   * Set campaign context for promo codes and CTAs
   */
  setCampaign(campaign: CampaignContext): this {
    this.campaignContext = campaign;
    return this;
  }

  /**
   * Convenience method to set just the promo code
   */
  setPromoCode(promoCode: string): this {
    this.campaignContext = { ...this.campaignContext, promoCode };
    return this;
  }

  /**
   * Set custom translations (overrides brand translations)
   */
  setTranslations(translations: TranslationsConfig): this {
    this.customTranslations = translations;
    return this;
  }

  /**
   * Set template metadata for fallback values (e.g., main_image_url from ZIP import)
   */
  setTemplateMetadata(metadata: TemplateMetadataContext | null | undefined): this {
    if (metadata) {
      this.templateMetadata = metadata;
    }
    return this;
  }

  /**
   * Get the resolved language for the current contact
   */
  private getResolvedLanguage(): string {
    if (!this.contactContext) return "en";
    return resolveContactLanguage(
      this.contactContext.language,
      this.contactContext.country,
      "en"
    );
  }

  /**
   * Build promo code HTML block
   */
  private buildPromoCodeBlock(): string {
    if (!this.campaignContext?.promoCode) return "";
    
    const code1 = this.campaignContext.promoCode;
    const code2 = this.campaignContext.promoCode2;
    const bgColor = this.brandContext?.primaryColor || "#4F46E5";
    
    let html = `<div style="text-align: center; padding: 20px; background: linear-gradient(135deg, ${bgColor}, ${this.brandContext?.secondaryColor || bgColor}); border-radius: 8px; margin: 20px 0;">
      <p style="color: #fff; font-size: 14px; margin: 0 0 10px 0;">Use promo code:</p>
      <p style="color: #fff; font-size: 24px; font-weight: bold; margin: 0; letter-spacing: 2px;">${code1}</p>`;
    
    if (code2) {
      html += `<p style="color: #fff; font-size: 12px; margin: 10px 0 0 0;">Or use: <strong>${code2}</strong></p>`;
    }
    
    html += `</div>`;
    return html;
  }

  /**
   * Build secondary promo code HTML block (promo_code_2_block)
   */
  private buildPromoCode2Block(): string {
    if (!this.campaignContext?.promoCode2) return "";
    
    const code2 = this.campaignContext.promoCode2;
    const bgColor = this.brandContext?.secondaryColor || this.brandContext?.primaryColor || "#7C3AED";
    
    return `<div style="text-align: center; padding: 15px; background: linear-gradient(135deg, ${bgColor}, ${this.brandContext?.primaryColor || bgColor}); border-radius: 8px; margin: 15px 0;">
      <p style="color: #fff; font-size: 12px; margin: 0 0 8px 0;">Secondary promo code:</p>
      <p style="color: #fff; font-size: 20px; font-weight: bold; margin: 0; letter-spacing: 2px;">${code2}</p>
    </div>`;
  }

  /**
   * Build hero image HTML block
   * Priority: brandContext.heroImageUrl > templateMetadata.brand_hero_images[brandName] > templateMetadata.main_image_url > empty
   */
  private buildHeroImageBlock(): string {
    let heroUrl = this.brandContext?.heroImageUrl;
    if (!heroUrl && this.templateMetadata?.brand_hero_images && this.brandContext?.name) {
      heroUrl = this.templateMetadata.brand_hero_images[this.brandContext.name];
    }
    if (!heroUrl) {
      heroUrl = this.templateMetadata?.main_image_url;
    }
    if (!heroUrl) return "";
    
    return `<img src="${heroUrl}" alt="Hero Banner" style="width: 100%; max-width: 600px; height: auto; display: block; margin: 0 auto;" />`;
  }

  /**
   * Build footer logo HTML block
   */
  private buildFooterLogoBlock(): string {
    const logoUrl = this.brandContext?.footerLogoUrl || this.brandContext?.logoUrl;
    if (!logoUrl) return "";
    
    return `<img src="${logoUrl}" alt="${this.brandContext?.name || 'Logo'}" style="max-width: 150px; height: auto; display: block; margin: 0 auto;" />`;
  }

  /**
   * Build CTA button HTML
   */
  private buildCtaButton(text?: string): string {
    const ctaUrl = this.campaignContext?.ctaUrl || this.brandContext?.websiteUrl || this.brandContext?.ctaUrl || "#";
    const ctaText = text || this.campaignContext?.ctaText || "Play Now";
    const ctaColor = this.brandContext?.ctaColor || "#10B981";
    
    return `<a href="${ctaUrl}" style="display: inline-block; background-color: ${ctaColor}; color: #fff; padding: 14px 28px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 16px;">${ctaText}</a>`;
  }

  /**
   * Build Language Bridge HTML for bilingual countries
   * Injects a "Read in [Language]" link at the top of emails for users in bilingual countries
   * Currently supports: Canada (EN→FR)
   * 
   * When clicked, this link:
   * 1. Shows the email in their preferred language
   * 2. Updates their language preference in the database permanently
   */
  private buildLanguageBridge(): string {
    if (!this.contactContext?.email) return "";
    
    const country = this.contactContext.country?.toUpperCase() || "";
    const language = this.getResolvedLanguage();
    const email = encodeURIComponent(this.contactContext.email);
    const brandId = this.contactContext.brandId || this.brandContext?.id || "";
    
    // Bilingual country mappings: country → [currentLang, alternateLang, linkText]
    const bilingualMappings: Record<string, { from: string; to: string; linkText: string }[]> = {
      "CANADA": [
        { from: "en", to: "fr", linkText: "Lire ce message en Français" },
        { from: "fr", to: "en", linkText: "Read this message in English" }
      ],
      "CA": [
        { from: "en", to: "fr", linkText: "Lire ce message en Français" },
        { from: "fr", to: "en", linkText: "Read this message in English" }
      ],
      "SWITZERLAND": [
        { from: "de", to: "fr", linkText: "Lire en Français" },
        { from: "de", to: "it", linkText: "Leggi in Italiano" },
        { from: "fr", to: "de", linkText: "Auf Deutsch lesen" },
        { from: "fr", to: "it", linkText: "Leggi in Italiano" },
        { from: "it", to: "de", linkText: "Auf Deutsch lesen" },
        { from: "it", to: "fr", linkText: "Lire en Français" }
      ],
      "CH": [
        { from: "de", to: "fr", linkText: "Lire en Français" },
        { from: "fr", to: "de", linkText: "Auf Deutsch lesen" }
      ],
      "BELGIUM": [
        { from: "fr", to: "nl", linkText: "Lees in het Nederlands" },
        { from: "nl", to: "fr", linkText: "Lire en Français" }
      ],
      "BE": [
        { from: "fr", to: "nl", linkText: "Lees in het Nederlands" },
        { from: "nl", to: "fr", linkText: "Lire en Français" }
      ]
    };
    
    const mappings = bilingualMappings[country];
    if (!mappings) return "";
    
    // Find the matching language switch option
    const match = mappings.find(m => m.from === language);
    if (!match) return "";
    
    // Build the switch URL that updates user preference and shows alternate language
    const switchUrl = `${this.appDomain}/api/contacts/set-language?email=${email}&lang=${match.to}&brandId=${brandId}`;
    
    return `
    <div style="background-color:#f5f5f5; text-align:center; padding:10px 20px; font-size:12px; border-bottom:1px solid #e0e0e0; font-family: Arial, sans-serif;">
      <a href="${switchUrl}" style="color:#555555; text-decoration:underline; font-weight:500;">
        ${match.linkText}
      </a>
    </div>`;
  }

  /**
   * Hide if Empty: Remove container elements when their translation content is empty
   * This handles conditional blocks like promo code boxes that should disappear when unused
   * 
   * Patterns detected:
   * - <div class="promo-code">{{ t.DynamicContentX }}</div> -> removed if empty
   * - <div data-hide-if-empty="true">{{ t.key }}</div> -> removed if empty
   * - Any container with only whitespace/empty content after translation
   */
  private hideEmptyBlocks(html: string, translations: TranslationsConfig, language: string): string {
    let result = html;
    const langTranslations = translations[language] || translations["en"] || {};
    
    // Pattern 1: Remove containers marked with data-hide-if-empty when translation is empty
    // <div data-hide-if-empty="true">{{ t.key }}</div>
    result = result.replace(
      /<([a-z]+)[^>]*data-hide-if-empty="true"[^>]*>\s*\{\{\s*t\.(\w+)\s*\}\}\s*<\/\1>/gi,
      (match, tag, key) => {
        const value = langTranslations[key] || "";
        if (!value.trim()) {
          return ""; // Remove entire block if empty
        }
        // Keep the block but inject the value (without the data attribute)
        return match.replace(`data-hide-if-empty="true"`, "").replace(/\{\{\s*t\.\w+\s*\}\}/, value);
      }
    );
    
    // Pattern 2: Remove promo-code class containers when content is empty
    // <div class="promo-code">{{ t.DynamicContentX }}</div>
    result = result.replace(
      /<([a-z]+)[^>]*class="[^"]*promo-code[^"]*"[^>]*>\s*\{\{\s*t\.(\w+)\s*\}\}\s*<\/\1>/gi,
      (match, tag, key) => {
        const value = langTranslations[key] || "";
        if (!value.trim()) {
          return ""; // Remove entire promo block if empty
        }
        return match.replace(/\{\{\s*t\.\w+\s*\}\}/, value);
      }
    );
    
    // Pattern 3: Remove promo-code containers with styled inline content when empty
    // <div class="promo-code" style="...">...{{ t.DynamicContent10 }}...</div>
    // Uses [^<]* instead of [\s\S]*? to avoid crossing into nested elements
    result = result.replace(
      /<div[^>]*class="[^"]*promo-code[^"]*"[^>]*>(?:[^<]*(?:<(?!\/div>)[^>]*>[^<]*)*)\{\{\s*t\.(\w+)\s*\}\}(?:[^<]*(?:<(?!\/div>)[^>]*>[^<]*)*)<\/div>/gi,
      (match, key) => {
        const value = langTranslations[key] || "";
        if (!value.trim()) {
          return "";
        }
        return match.replace(/\{\{\s*t\.\w+\s*\}\}/, value);
      }
    );
    
    // Pattern 4: Generic conditional blocks - any element with only a translation placeholder
    // that resolves to empty should be removed (checks for common wrapper elements)
    const conditionalTags = ['div', 'span', 'p', 'td', 'section'];
    for (const tag of conditionalTags) {
      const regex = new RegExp(
        `<${tag}([^>]*)>\\s*\\{\\{\\s*t\\.(\\w+)\\s*\\}\\}\\s*<\\/${tag}>`,
        'gi'
      );
      result = result.replace(regex, (match, attrs, key) => {
        const value = langTranslations[key] || "";
        // Only auto-hide if the element has conditional styling hints
        const hasConditionalHint = 
          attrs.includes('data-conditional') ||
          attrs.includes('promo') ||
          attrs.includes('optional') ||
          attrs.includes('bonus');
        
        if (!value.trim() && hasConditionalHint) {
          return ""; // Remove block if empty and has conditional hint
        }
        // Otherwise just replace the placeholder
        return match.replace(/\{\{\s*t\.\w+\s*\}\}/, value);
      });
    }
    
    // Pattern 5: Remove empty table rows (common in email templates)
    // <tr data-hide-if-empty="true">...</tr>
    result = result.replace(
      /<tr[^>]*data-hide-if-empty="true"[^>]*>[\s\S]*?\{\{\s*t\.(\w+)\s*\}\}[\s\S]*?<\/tr>/gi,
      (match, key) => {
        const value = langTranslations[key] || "";
        if (!value.trim()) {
          return ""; // Remove entire row if empty
        }
        return match.replace(`data-hide-if-empty="true"`, "").replace(/\{\{\s*t\.\w+\s*\}\}/, value);
      }
    );
    
    return result;
  }

  /**
   * Render template with all variables injected
   */
  render(template: string): string {
    let result = template;
    const language = this.getResolvedLanguage();

    // 1. First, merge translations
    // Merge default translations with custom/brand translations
    const mergedTranslations: TranslationsConfig = { ...DEFAULT_TRANSLATIONS };
    if (this.customTranslations) {
      for (const [lang, trans] of Object.entries(this.customTranslations)) {
        mergedTranslations[lang] = { ...mergedTranslations[lang], ...trans };
      }
    }
    
    // 1a. HIDE IF EMPTY: Remove conditional blocks before standard translation injection
    // This handles promo code boxes, optional content, etc. that should disappear when empty
    result = this.hideEmptyBlocks(result, mergedTranslations, language);
    
    // 1b. Now render remaining translations normally
    result = renderTranslations(result, language, mergedTranslations);

    // 2. Inject HTML component blocks (full HTML replacement)
    const htmlComponents: Record<string, string> = {
      "{{promo_code_block}}": this.buildPromoCodeBlock(),
      "{{ promo_code_block }}": this.buildPromoCodeBlock(),
      "{{promo_code_2_block}}": this.buildPromoCode2Block(),
      "{{ promo_code_2_block }}": this.buildPromoCode2Block(),
      "{{hero_image}}": this.buildHeroImageBlock(),
      "{{ hero_image }}": this.buildHeroImageBlock(),
      "{{footer_logo}}": this.buildFooterLogoBlock(),
      "{{ footer_logo }}": this.buildFooterLogoBlock(),
      "{{cta_button}}": this.buildCtaButton(),
      "{{ cta_button }}": this.buildCtaButton(),
    };
    
    for (const [key, value] of Object.entries(htmlComponents)) {
      result = result.replace(new RegExp(key.replace(/[{}]/g, '\\$&'), 'g'), value);
    }

    // 3. Inject brand assets ({{brand.key}} patterns)
    if (this.brandContext) {
      const ctaUrl = this.campaignContext?.ctaUrl || this.brandContext.websiteUrl || this.brandContext.ctaUrl || "#";
      // Hero image fallback: brandContext.heroImageUrl > templateMetadata.brand_hero_images[brandName] > templateMetadata.main_image_url
      let heroImageFallback = this.brandContext.heroImageUrl || "";
      if (!heroImageFallback && this.templateMetadata?.brand_hero_images && this.brandContext.name) {
        heroImageFallback = this.templateMetadata.brand_hero_images[this.brandContext.name] || "";
      }
      if (!heroImageFallback) {
        heroImageFallback = this.templateMetadata?.main_image_url || "";
      }
      const brandVars: Record<string, string> = {
        "{{brand.logo_url}}": this.brandContext.logoUrl || "",
        "{{brand.hero_image}}": heroImageFallback,
        "{{brand.hero_image_url}}": heroImageFallback,
        "{{brand.primary_color}}": this.brandContext.primaryColor || "#4F46E5",
        "{{brand.secondary_color}}": this.brandContext.secondaryColor || "#7C3AED",
        "{{brand.cta_color}}": this.brandContext.ctaColor || "#10B981",
        "{{brand.button_color}}": this.brandContext.ctaColor || "#10B981",
        "{{brand.footer_logo}}": this.brandContext.footerLogoUrl || this.brandContext.logoUrl || "",
        "{{brand.brand_name}}": this.brandContext.name || "",
        "{{brand.cta_url}}": ctaUrl,
        "{{brand.unsubscribe_url}}": "{{unsubscribe_link}}",
        "{{brand_name}}": this.brandContext.name || "",
        "{{ brand.logo_url }}": this.brandContext.logoUrl || "",
        "{{ brand.hero_image }}": heroImageFallback,
        "{{ brand.hero_image_url }}": heroImageFallback,
        "{{ brand.primary_color }}": this.brandContext.primaryColor || "#4F46E5",
        "{{ brand.secondary_color }}": this.brandContext.secondaryColor || "#7C3AED",
        "{{ brand.cta_color }}": this.brandContext.ctaColor || "#10B981",
        "{{ brand.button_color }}": this.brandContext.ctaColor || "#10B981",
        "{{ brand.footer_logo }}": this.brandContext.footerLogoUrl || this.brandContext.logoUrl || "",
        "{{ brand.brand_name }}": this.brandContext.name || "",
        "{{ brand.cta_url }}": ctaUrl,
        "{{ brand.unsubscribe_url }}": "{{unsubscribe_link}}",
        "{{ brand_name }}": this.brandContext.name || "",
      };
      
      for (const [key, value] of Object.entries(brandVars)) {
        result = result.replace(new RegExp(key.replace(/[{}]/g, '\\$&'), 'g'), value);
      }
    }

    // 4. Inject promo codes
    if (this.campaignContext) {
      const promoVars: Record<string, string> = {
        "{{promo_code}}": this.campaignContext.promoCode || "",
        "{{ promo_code }}": this.campaignContext.promoCode || "",
        "{{promo_code_2}}": this.campaignContext.promoCode2 || "",
        "{{ promo_code_2 }}": this.campaignContext.promoCode2 || "",
        "{{cta_url}}": this.campaignContext.ctaUrl || this.brandContext?.websiteUrl || this.brandContext?.ctaUrl || "",
        "{{ cta_url }}": this.campaignContext.ctaUrl || this.brandContext?.websiteUrl || this.brandContext?.ctaUrl || "",
      };
      
      for (const [key, value] of Object.entries(promoVars)) {
        result = result.replace(new RegExp(key.replace(/[{}]/g, '\\$&'), 'g'), value);
      }
    }

    // 4b. Inject {{ user_language }} with resolved contact language
    const resolvedLang = this.getResolvedLanguage();
    const langVars: Record<string, string> = {
      "{{user_language}}": resolvedLang,
      "{{ user_language }}": resolvedLang,
    };
    for (const [key, value] of Object.entries(langVars)) {
      result = result.replace(new RegExp(key.replace(/[{}]/g, '\\$&'), 'g'), value);
    }

    // 5. Inject contact variables
    if (this.contactContext) {
      // Use contact.id for unsubscribe/preferences links (RFC 8058 compliant)
      // Include brandId for per-brand unsubscribe functionality
      const contactIdentifier = this.contactContext.id || this.contactContext.email;
      const brandId = this.contactContext.brandId || this.brandContext?.id;
      const unsubscribeUrl = this.appDomain 
        ? brandId 
          ? `https://${this.appDomain}/unsubscribe/${contactIdentifier}/${brandId}`
          : `https://${this.appDomain}/unsubscribe/${contactIdentifier}`
        : `#unsubscribe`;
      const preferencesUrl = this.appDomain 
        ? brandId
          ? `https://${this.appDomain}/preferences/${contactIdentifier}/${brandId}`
          : `https://${this.appDomain}/preferences/${contactIdentifier}`
        : `#preferences`;
      
      const fullName = [this.contactContext.firstName, this.contactContext.lastName]
        .filter(Boolean).join(" ") || this.contactContext.email;
        
      const contactVars: Record<string, string> = {
        "{{email}}": this.contactContext.email,
        "{{ email }}": this.contactContext.email,
        "{{first_name}}": this.contactContext.firstName || "",
        "{{ first_name }}": this.contactContext.firstName || "",
        "{{last_name}}": this.contactContext.lastName || "",
        "{{ last_name }}": this.contactContext.lastName || "",
        "{{full_name}}": fullName,
        "{{ full_name }}": fullName,
        "{{unsubscribe_link}}": unsubscribeUrl,
        "{{ unsubscribe_link }}": unsubscribeUrl,
        "{{preferences_link}}": preferencesUrl,
        "{{ preferences_link }}": preferencesUrl,
      };
      
      for (const [key, value] of Object.entries(contactVars)) {
        result = result.replace(new RegExp(key.replace(/[{}]/g, '\\$&'), 'g'), value);
      }
    }

    // 6. Inject legacy unprefixed brand tags (for backwards compatibility)
    if (this.brandContext) {
      // Legacy vars also use hero image fallback from template metadata
      const legacyHeroFallback = this.brandContext.heroImageUrl || this.templateMetadata?.main_image_url || "";
      const legacyVars: Record<string, string> = {
        "{{logo_url}}": this.brandContext.logoUrl || "",
        "{{ logo_url }}": this.brandContext.logoUrl || "",
        "{{primary_color}}": this.brandContext.primaryColor || "#4F46E5",
        "{{ primary_color }}": this.brandContext.primaryColor || "#4F46E5",
        "{{secondary_color}}": this.brandContext.secondaryColor || "#7C3AED",
        "{{ secondary_color }}": this.brandContext.secondaryColor || "#7C3AED",
        "{{cta_color}}": this.brandContext.ctaColor || "#10B981",
        "{{ cta_color }}": this.brandContext.ctaColor || "#10B981",
        "{{hero_image_url}}": legacyHeroFallback,
        "{{ hero_image_url }}": legacyHeroFallback,
      };
      
      for (const [key, value] of Object.entries(legacyVars)) {
        result = result.replace(new RegExp(key.replace(/[{}]/g, '\\$&'), 'g'), value);
      }
    }

    // 7. Replace CTA button href="#" with brand websiteUrl
    // This catches templates with hardcoded href="#" on CTA buttons
    if (this.brandContext?.websiteUrl) {
      // Replace href="#" on elements with cta-button class
      result = result.replace(
        /<a([^>]*class="[^"]*cta-button[^"]*"[^>]*)href="#"/gi,
        `<a$1href="${this.brandContext.websiteUrl}"`
      );
      // Also replace href="#" before class attribute
      result = result.replace(
        /<a([^>]*)href="#"([^>]*class="[^"]*cta-button[^"]*")/gi,
        `<a$1href="${this.brandContext.websiteUrl}"$2`
      );
    }

    // 8. Inject Language Bridge for bilingual countries (Canada EN↔FR, etc.)
    // This adds a "Read in [Language]" link at the very top of the email
    const languageBridge = this.buildLanguageBridge();
    if (languageBridge) {
      // Inject right after <body> tag
      result = result.replace(/<body([^>]*)>/i, `<body$1>${languageBridge}`);
    }

    return result;
  }

  /**
   * Wrap email HTML with global styles (grey background, white container)
   */
  private wrapWithGlobalStyles(html: string): string {
    // Check if the HTML already has proper structure (html/body tags)
    const hasHtmlTag = /<html[\s>]/i.test(html);
    const hasBodyTag = /<body[\s>]/i.test(html);
    
    // Global email styles for professional appearance (kept for web preview)
    const globalStyles = `
      <style type="text/css">
        body {
          background-color: #f4f4f4 !important;
          margin: 0;
          padding: 20px 0;
          font-family: Arial, sans-serif;
          -webkit-font-smoothing: antialiased;
        }
        .email-wrapper {
          background-color: #f4f4f4;
          padding: 20px 0;
          width: 100%;
        }
        .email-container {
          background-color: #ffffff !important;
          max-width: 600px;
          margin: 0 auto;
          box-shadow: 0 4px 10px rgba(0,0,0,0.1);
          border-radius: 4px;
        }
      </style>
    `;
    
    if (hasHtmlTag && hasBodyTag) {
      // For emails with existing structure, we need to:
      // 1. Add inline styles to body tag (email clients strip <style> tags)
      // 2. Wrap body content in email-wrapper/email-container divs
      let result = html;
      
      // Inject styles into head for web preview
      if (/<head[\s>]/i.test(result)) {
        result = result.replace(/<\/head>/i, `${globalStyles}</head>`);
      } else {
        result = result.replace(/<html([^>]*)>/i, `<html$1><head>${globalStyles}</head>`);
      }
      
      // Add inline styles to body tag for email client compatibility
      result = result.replace(
        /<body([^>]*)>/i,
        '<body$1 style="background-color: #f4f4f4 !important; margin: 0; padding: 20px 0;">'
      );
      
      // Wrap body content in email-wrapper table (tables work better in email clients)
      // Find the content after <body...> and before </body>
      const bodyMatch = result.match(/<body[^>]*>([\s\S]*)<\/body>/i);
      if (bodyMatch) {
        const bodyContent = bodyMatch[1];
        const wrappedContent = `
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #f4f4f4;">
    <tr>
      <td align="center" style="padding: 20px 0;">
        <table width="600" border="0" cellspacing="0" cellpadding="0" style="background-color: #ffffff; max-width: 600px; box-shadow: 0 4px 10px rgba(0,0,0,0.1); border-radius: 4px;">
          <tr>
            <td>
              ${bodyContent}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
`;
        result = result.replace(/<body([^>]*)>[\s\S]*<\/body>/i, `<body$1>${wrappedContent}</body>`);
      }
      
      return result;
    } else {
      // Wrap content in full HTML structure with email wrapper table
      return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${globalStyles}
</head>
<body style="background-color: #f4f4f4 !important; margin: 0; padding: 20px 0;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #f4f4f4;">
    <tr>
      <td align="center" style="padding: 20px 0;">
        <table width="600" border="0" cellspacing="0" cellpadding="0" style="background-color: #ffffff; max-width: 600px; box-shadow: 0 4px 10px rgba(0,0,0,0.1); border-radius: 4px;">
          <tr>
            <td>
              ${html}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
    }
  }

  /**
   * Render email with subject and body
   */
  renderEmail(subject: string, html: string, text?: string): { subject: string; html: string; text: string } {
    const renderedHtml = this.render(html);
    return {
      subject: this.render(subject),
      html: this.wrapWithGlobalStyles(renderedHtml),
      text: text ? this.render(text) : "",
    };
  }
}

/**
 * Factory function to create a configured injection engine
 */
export function createInjectionEngine(): UniversalInjectionEngine {
  return new UniversalInjectionEngine();
}
