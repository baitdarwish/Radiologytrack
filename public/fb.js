// All Firebase imports go through this file so the SDK version is set in one place.
export { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
export {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  sendPasswordResetEmail, signOut, updateProfile, GoogleAuthProvider, signInWithPopup,
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
export {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, getDoc, setDoc, updateDoc, addDoc, deleteDoc, collection, onSnapshot, query, orderBy, limit,
  serverTimestamp, writeBatch, getDocs,
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';
