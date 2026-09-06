export const COUNTRY_TIMEZONE_MAP: Record<string, string> = {
  "United States": "America/New_York",
  "USA": "America/New_York",
  "US": "America/New_York",
  "Canada": "America/Toronto",
  "CA": "America/Toronto",
  "United Kingdom": "Europe/London",
  "UK": "Europe/London",
  "GB": "Europe/London",
  "Germany": "Europe/Berlin",
  "DE": "Europe/Berlin",
  "France": "Europe/Paris",
  "FR": "Europe/Paris",
  "Spain": "Europe/Madrid",
  "ES": "Europe/Madrid",
  "Italy": "Europe/Rome",
  "IT": "Europe/Rome",
  "Netherlands": "Europe/Amsterdam",
  "NL": "Europe/Amsterdam",
  "Belgium": "Europe/Brussels",
  "BE": "Europe/Brussels",
  "Poland": "Europe/Warsaw",
  "PL": "Europe/Warsaw",
  "Portugal": "Europe/Lisbon",
  "PT": "Europe/Lisbon",
  "Austria": "Europe/Vienna",
  "AT": "Europe/Vienna",
  "Switzerland": "Europe/Zurich",
  "CH": "Europe/Zurich",
  "Sweden": "Europe/Stockholm",
  "SE": "Europe/Stockholm",
  "Norway": "Europe/Oslo",
  "NO": "Europe/Oslo",
  "Denmark": "Europe/Copenhagen",
  "DK": "Europe/Copenhagen",
  "Finland": "Europe/Helsinki",
  "FI": "Europe/Helsinki",
  "Ireland": "Europe/Dublin",
  "IE": "Europe/Dublin",
  "Greece": "Europe/Athens",
  "GR": "Europe/Athens",
  "Czech Republic": "Europe/Prague",
  "CZ": "Europe/Prague",
  "Romania": "Europe/Bucharest",
  "RO": "Europe/Bucharest",
  "Hungary": "Europe/Budapest",
  "HU": "Europe/Budapest",
  "Brazil": "America/Sao_Paulo",
  "BR": "America/Sao_Paulo",
  "Argentina": "America/Buenos_Aires",
  "AR": "America/Buenos_Aires",
  "Mexico": "America/Mexico_City",
  "MX": "America/Mexico_City",
  "Colombia": "America/Bogota",
  "CO": "America/Bogota",
  "Chile": "America/Santiago",
  "CL": "America/Santiago",
  "Peru": "America/Lima",
  "PE": "America/Lima",
  "Australia": "Australia/Sydney",
  "AU": "Australia/Sydney",
  "New Zealand": "Pacific/Auckland",
  "NZ": "Pacific/Auckland",
  "Japan": "Asia/Tokyo",
  "JP": "Asia/Tokyo",
  "South Korea": "Asia/Seoul",
  "KR": "Asia/Seoul",
  "China": "Asia/Shanghai",
  "CN": "Asia/Shanghai",
  "India": "Asia/Kolkata",
  "IN": "Asia/Kolkata",
  "Singapore": "Asia/Singapore",
  "SG": "Asia/Singapore",
  "Malaysia": "Asia/Kuala_Lumpur",
  "MY": "Asia/Kuala_Lumpur",
  "Thailand": "Asia/Bangkok",
  "TH": "Asia/Bangkok",
  "Vietnam": "Asia/Ho_Chi_Minh",
  "VN": "Asia/Ho_Chi_Minh",
  "Philippines": "Asia/Manila",
  "PH": "Asia/Manila",
  "Indonesia": "Asia/Jakarta",
  "ID": "Asia/Jakarta",
  "Russia": "Europe/Moscow",
  "RU": "Europe/Moscow",
  "Turkey": "Europe/Istanbul",
  "TR": "Europe/Istanbul",
  "Israel": "Asia/Jerusalem",
  "IL": "Asia/Jerusalem",
  "United Arab Emirates": "Asia/Dubai",
  "UAE": "Asia/Dubai",
  "AE": "Asia/Dubai",
  "South Africa": "Africa/Johannesburg",
  "ZA": "Africa/Johannesburg",
  "Egypt": "Africa/Cairo",
  "EG": "Africa/Cairo",
  "Nigeria": "Africa/Lagos",
  "NG": "Africa/Lagos",
  "Kenya": "Africa/Nairobi",
  "KE": "Africa/Nairobi",
};

export function getTimezoneFromCountry(country: string | null | undefined): string {
  if (!country) return "UTC";
  
  const normalized = country.trim();
  
  if (COUNTRY_TIMEZONE_MAP[normalized]) {
    return COUNTRY_TIMEZONE_MAP[normalized];
  }
  
  const upperKey = normalized.toUpperCase();
  for (const [key, tz] of Object.entries(COUNTRY_TIMEZONE_MAP)) {
    if (key.toUpperCase() === upperKey) {
      return tz;
    }
  }
  
  return "UTC";
}

export function normalizeContactTimezone(
  timezone: string | null | undefined, 
  country: string | null | undefined
): string {
  if (timezone && timezone !== "UTC" && timezone.includes("/")) {
    return timezone;
  }
  
  if (!timezone || timezone === "UTC" || timezone === "") {
    return getTimezoneFromCountry(country);
  }
  
  return timezone;
}

export function getLocalHourFromUTC(utcHour: number, timezone: string): number {
  try {
    const now = new Date();
    const utcDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), utcHour, 0, 0));
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", hour12: false });
    const localHour = parseInt(formatter.format(utcDate), 10);
    return isNaN(localHour) ? utcHour : (localHour === 24 ? 0 : localHour);
  } catch {
    return utcHour;
  }
}

export function shouldSendAtLocalTime(
  timezone: string,
  targetLocalHour: number,
  currentUtcHour: number
): boolean {
  const localHour = getLocalHourFromUTC(currentUtcHour, timezone);
  return localHour === targetLocalHour;
}

export function getUtcHourForLocalTime(timezone: string, targetLocalHour: number): number {
  try {
    const now = new Date();
    const localDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), targetLocalHour, 0, 0));
    const utcFormatter = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "numeric", hour12: false });
    const localFormatter = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", hour12: false });
    const localHourAtUtcTarget = parseInt(localFormatter.format(localDate), 10);
    const offset = ((localHourAtUtcTarget === 24 ? 0 : localHourAtUtcTarget) - targetLocalHour + 24) % 24;
    return (targetLocalHour - offset + 24) % 24;
  } catch {
    return targetLocalHour;
  }
}

export function groupContactsByDeliveryHour(
  contacts: Array<{ id: number; timezone: string | null; country: string | null }>,
  targetLocalHour: number = 18
): Map<number, number[]> {
  const hourGroups = new Map<number, number[]>();
  
  for (const contact of contacts) {
    const tz = normalizeContactTimezone(contact.timezone, contact.country);
    const utcHour = getUtcHourForLocalTime(tz, targetLocalHour);
    
    if (!hourGroups.has(utcHour)) {
      hourGroups.set(utcHour, []);
    }
    hourGroups.get(utcHour)!.push(contact.id);
  }
  
  return hourGroups;
}
