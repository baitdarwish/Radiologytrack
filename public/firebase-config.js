// Firebase web config. Radiologytrack lives inside the "Radiology Rota" Firebase project,
// so all of its data uses collections that start with "rt_" to stay apart from the Rota app.
// These values are public by design; access is controlled by firestore.rules.
export const firebaseConfig = {
  apiKey: 'AIzaSyAI9uFCTur7un4V7EFYY5csOPT2Ftg_tIE',
  authDomain: 'radiology-rota-om.firebaseapp.com',
  projectId: 'radiology-rota-om',
  storageBucket: 'radiology-rota-om.firebasestorage.app',
  messagingSenderId: '525364022226',
  appId: '1:525364022226:web:79e874ec3c95fd7abcd60b',
};

// The account that is the Radiologytrack admin (must match firestore.rules).
export const ADMIN_EMAIL = 'baitdarwish@gmail.com';

// The Duty rota app (same Firebase project, its own Hosting site). Shown on the Apps page to
// logins that are members of the rota.
export const ROTA_URL = 'https://radiology-rota-om.web.app';
