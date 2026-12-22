/**
 * Optional Firebase Cloud Sync configuration.
 * Leave enabled: false for pure offline IndexedDB mode.
 *
 * To enable cross-device sync on the online hosted version:
 * 1. Create a Firebase project (https://console.firebase.google.com)
 * 2. Enable Authentication (Google Sign-In) & Cloud Firestore
 * 3. Paste your web app config below and set enabled: true
 */
window.PEDS_CLOUD_CONFIG = {
  enabled: false,
  firebase: {
    apiKey: '',
    authDomain: '',
    projectId: '',
    storageBucket: '',
    messagingSenderId: '',
    appId: ''
  },
  collection: 'peds_qbank_progress'
};
