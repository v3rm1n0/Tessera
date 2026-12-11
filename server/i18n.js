// Texts that end up inside generated files (Excel exports). The web UI has its own dictionary in
// public/js/i18n.js; exports take a ?lang=de|en query parameter because the server does not know
// the language of the person downloading.

const HEADERS = {
  en: {
    scans: ['Time', 'Section', 'Subsection', 'UUID', 'Name', 'Result', 'Scan no.', 'Scanner', 'Voided', 'Station'],
    tickets: ['Section', 'Subsection', 'UUID', 'Created', 'Name (recipient)'],
    cardList: ['Section', 'UUID', 'Name (recipient)'],
    codesImport: ['Section', 'Subsection', 'Name', 'UUID'],
  },
  de: {
    scans: ['Zeit', 'Abteilung', 'Unterabteilung', 'UUID', 'Name', 'Ergebnis', 'Scan-Nr.', 'Scanner', 'Rückgängig', 'Station'],
    tickets: ['Abteilung', 'Unterabteilung', 'UUID', 'Erstellt', 'Name (Empfänger)'],
    cardList: ['Abteilung', 'UUID', 'Name (Empfänger)'],
    codesImport: ['Abteilung', 'Unterabteilung', 'Name', 'UUID'],
  },
};

// the two sheets of the code import template: codes to fill in, and the sections to pick from
const TEMPLATE_SHEETS = {
  en: ['Codes', 'Sections'],
  de: ['Codes', 'Abteilungen'],
};

// the sheet of an event that has no sections yet
const EMPTY_SHEET = { en: 'Empty', de: 'Leer' };

const RESULTS = {
  en: { OK: 'OK', DOUBLE: 'Duplicate' },
  de: { OK: 'OK', DOUBLE: 'Doppelt' },
};

/** 'de' or 'en'; anything else falls back to English. */
export function normalizeLang(value) {
  return value === 'de' ? 'de' : 'en';
}

export function emptySheetName(lang) {
  return EMPTY_SHEET[normalizeLang(lang)];
}

export function excelHeaders(lang, sheet) {
  return HEADERS[normalizeLang(lang)][sheet];
}

/** The header of an Excel column in every language, e.g. ['Section', 'Abteilung']. */
export function headerNames(sheet, column) {
  return Object.values(HEADERS).map(headers => headers[sheet][column]);
}

export function templateSheetNames(lang) {
  return TEMPLATE_SHEETS[normalizeLang(lang)];
}

export function resultLabel(lang, result) {
  return RESULTS[normalizeLang(lang)][result] ?? result;
}
