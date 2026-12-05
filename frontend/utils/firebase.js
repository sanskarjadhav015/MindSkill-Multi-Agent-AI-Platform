import { initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider } from "firebase/auth";

/**
 * ============================================================================
 * FIREBASE CLIENT SDK INITIALIZATION (Frontend)
 * ============================================================================
 * Target Project: mindskill-ai-platform-0455
 * Project Number: 374042333077
 * Powers client-side Google OAuth popup login (`signInWithPopup`).
 * ============================================================================
 */
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "AIzaSyB9gLgc5coDm2b8dbNKA7KiUvGT1GaD0co",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "mindskill-ai-platform-0455.firebaseapp.com",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "mindskill-ai-platform-0455",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "mindskill-ai-platform-0455.firebasestorage.app",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "374042333077",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:374042333077:web:86239851a215210fae309c",
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID || "G-7SDE5XJC68"
};

const app = initializeApp(firebaseConfig);

export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
  prompt: "select_account"
});
