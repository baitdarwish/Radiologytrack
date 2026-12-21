// Copy of the Duty rota app's default layout (Radiology-Rota-App/public/template.js), used only when
// the rota workspace (config/app) has no layout of its own.
// Default posting layout. Supervisors can change slot counts, labels and leads in Settings.
// xlsx: where this area lives in the Excel rota workbook (used by "Import from Excel").
export const SHIFTS = [
  { code: "M", name: "Morning", color: "m" },
  { code: "A", name: "Afternoon", color: "a" },
  { code: "E", name: "Evening", color: "e" },
  { code: "N", name: "Night", color: "n" },
];

export const DEFAULT_TEMPLATE = [
  // ---------- MORNING ----------
  { id: "oldXrayCt", shift: "M", site: "Old Hospital", label: "Xray + CT", slots: 1, table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["C"] } },
  { id: "oldReception", shift: "M", site: "Old Hospital", label: "Reception", slots: 1, table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["D"] } },
  { id: "mainXray", shift: "M", site: "New Hospital", label: "Xray", slots: 1, lead: "MUNA, NOOR", table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["E"] } },
  { id: "mainOpg", shift: "M", site: "New Hospital", label: "Xray + OPG", slots: 1, lead: "MUNA, NOOR", table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["F"] } },
  { id: "mainAE", shift: "M", site: "New Hospital", label: "A&E", slots: 1, lead: "MUNA, NOOR", table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["G"] } },
  { id: "mainFluoro", shift: "M", site: "New Hospital", label: "Fluoro", slots: 1, lead: "MUNA, NOOR", table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["H"] } },
  { id: "mainOT", shift: "M", site: "New Hospital", label: "OT", slots: 2, lead: "MUNA, NOOR", table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["I", "J"] } },
  { id: "mainMobile", shift: "M", site: "New Hospital", label: "Mobile", slots: 3, lead: "MUNA, NOOR", table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["K", "L", "M"] } },
  { id: "mainMammo", shift: "M", site: "New Hospital", label: "Mammo", slots: 1, lead: "MUNA, NOOR", table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["N"] } },
  { id: "ct1", shift: "M", site: "New Hospital", label: "CT 1", slots: 2, table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["O", "P"] } },
  { id: "ct2", shift: "M", site: "New Hospital", label: "CT 2", slots: 2, lead: "MAANSINGH", table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["Q", "R"] } },
  { id: "mri", shift: "M", site: "New Hospital", label: "MRI", slots: 2, lead: "SHINE", table: "Hospital", xlsx: { sheet: "Hospital Posting", cols: ["S", "T"] } },
  { id: "opdA", shift: "M", site: "OPD A", label: "General", slots: 2, lead: "MAHIR", table: "OPD", xlsx: { sheet: "OPD-Cardiac-SPC Posting", cols: ["C", "D"] } },
  { id: "opdABmd", shift: "M", site: "OPD A", label: "BMD", slots: 1, lead: "MAHIR", table: "OPD", xlsx: { sheet: "OPD-Cardiac-SPC Posting", cols: ["E"] } },
  { id: "opdB", shift: "M", site: "OPD B", label: "General", slots: 3, lead: "DIANA", table: "OPD", xlsx: { sheet: "OPD-Cardiac-SPC Posting", cols: ["F", "G", "H"] } },
  { id: "cardXray", shift: "M", site: "Cardiac Center", label: "Xray", slots: 1, table: "OPD", xlsx: { sheet: "OPD-Cardiac-SPC Posting", cols: ["I"] } },
  { id: "cardCT", shift: "M", site: "Cardiac Center", label: "CT", slots: 2, lead: "ALI", table: "OPD", xlsx: { sheet: "OPD-Cardiac-SPC Posting", cols: ["J", "K"] } },
  { id: "cardMRI", shift: "M", site: "Cardiac Center", label: "MRI", slots: 2, lead: "ABDULLAH", table: "OPD", xlsx: { sheet: "OPD-Cardiac-SPC Posting", cols: ["L", "M"] } },
  { id: "spcM", shift: "M", site: "SPC", label: "General", slots: 2, lead: "SALIM", table: "OPD", xlsx: { sheet: "OPD-Cardiac-SPC Posting", cols: ["N", "O"] } },
  // ---------- AFTERNOON ----------
  { id: "aftHosp", shift: "A", site: "New Hospital", label: "Hospital", slots: 4, table: "Shifts", xlsx: { sheet: "Shift Summary", cols: ["AG", "AH", "AI", "AJ"] } },
  { id: "aftMri", shift: "A", site: "New Hospital", label: "MRI", slots: 2, table: "Shifts", xlsx: { sheet: "Shift Summary", cols: ["AK", "AL"] } },
  { id: "aftSpc", shift: "A", site: "SPC", label: "SPC", slots: 1, table: "Shifts", xlsx: { sheet: "Shift Summary", cols: ["AM"] } },
  // ---------- EVENING (Ramadan) ----------
  { id: "eve", shift: "E", site: "New Hospital", label: "Evening", slots: 4, table: "Shifts", xlsx: { sheet: "Shift Summary", cols: ["AN", "AO", "AP", "AQ"] } },
  // ---------- NIGHT ----------
  { id: "ngtHosp", shift: "N", site: "New Hospital", label: "Hospital", slots: 4, table: "Shifts", xlsx: { sheet: "Shift Summary", cols: ["AR", "AS", "AT", "AU"] } },
  { id: "ngtSpc", shift: "N", site: "SPC", label: "SPC", slots: 1, table: "Shifts", xlsx: { sheet: "Shift Summary", cols: ["AV"] } },
];

export const DEFAULT_HOURS = { M: 7, A: 7, E: 0, N: 10 };
export const DEFAULT_LEAVE_CODES = [
  { code: "L", label: "Leave", hours: 0, kind: "leave" },
  { code: "T", label: "Training", hours: 7, kind: "duty" },
  { code: "R", label: "Rest after night", hours: 0, kind: "off" },
];
export const DEFAULT_WEEKEND = [5, 6]; // Friday, Saturday (JS getDay)
