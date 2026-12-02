// ============================================================
//  MY TRADE - Firebase Authentication & Cloud Firestore Sync
//  Firebase Project: mytrade-fe152
// ============================================================

const firebaseConfig = {
    apiKey: "AIzaSyDMGGzFEQxIKv_0GRA54o3ScNqeomos7YU",
    authDomain: "mytrade-fe152.firebaseapp.com",
    projectId: "mytrade-fe152",
    storageBucket: "mytrade-fe152.firebasestorage.app",
    messagingSenderId: "752357652804",
    appId: "1:752357652804:web:680330127d833c1f383f11",
    measurementId: "G-DHNZCFDCPT"
};

// Initialize Firebase App
firebase.initializeApp(firebaseConfig);

// Firebase services
const auth = firebase.auth();
const db = firebase.firestore();
const analytics = firebase.analytics();

// Enable multi-tab & offline persistence for seamless cross-device sync
db.enablePersistence({ synchronizeTabs: true }).catch(() => {
    // Ignore if browser/multiple tabs restrict persistence
});

// Google Auth Provider
const googleProvider = new firebase.auth.GoogleAuthProvider();
googleProvider.addScope('email');
googleProvider.addScope('profile');
googleProvider.setCustomParameters({ prompt: 'select_account' });

// ── Cloud Firestore Sync Module ───────────────────────────────
const CloudSync = {
    status: 'signed-out', // 'signed-out' | 'syncing' | 'synced' | 'error'
    unsubscribe: null,
    isApplyingCloud: false,
    syncTimer: null,
    lastPushedAt: 0,

    // Extract only trading data to store in Firestore per Google UID
    getSyncablePayload(data) {
        return JSON.parse(JSON.stringify({
            codeVault: data.codeVault || DEFAULT_DATA.codeVault,
            strategies: data.strategies || DEFAULT_DATA.strategies,
            backtests: data.backtests || DEFAULT_DATA.backtests,
            vpsServers: data.vpsServers || DEFAULT_DATA.vpsServers,
            journalTrades: data.journalTrades || DEFAULT_DATA.journalTrades,
            brokerVault: {
                masterPinHash: (data.brokerVault && data.brokerVault.masterPinHash) || DEFAULT_DATA.brokerVault.masterPinHash,
                isUnlocked: false, // Keep lock state per-device for security
                accounts: (data.brokerVault && data.brokerVault.accounts) || DEFAULT_DATA.brokerVault.accounts
            }
        }));
    },

    // Apply downloaded cloud data to local state without triggering a re-upload loop
    applyCloudPayload(payload) {
        if (!payload || typeof payload !== 'object') return;
        this.isApplyingCloud = true;
        try {
            const currentUnlock = AppState.data.brokerVault ? AppState.data.brokerVault.isUnlocked : false;

            if (payload.codeVault) AppState.data.codeVault = payload.codeVault;
            if (payload.strategies) AppState.data.strategies = payload.strategies;
            if (payload.backtests) AppState.data.backtests = payload.backtests;
            if (payload.vpsServers) AppState.data.vpsServers = payload.vpsServers;
            if (payload.journalTrades) AppState.data.journalTrades = payload.journalTrades;
            if (payload.brokerVault) {
                let cloudPinHash = payload.brokerVault.masterPinHash || DEFAULT_DATA.brokerVault.masterPinHash;
                if (cloudPinHash === "81dc9bdb52d04dc20036dbd8313ed055" || cloudPinHash === "hash_170842") {
                    cloudPinHash = DEFAULT_DATA.brokerVault.masterPinHash;
                }
                AppState.data.brokerVault = {
                    masterPinHash: cloudPinHash,
                    isUnlocked: currentUnlock,
                    accounts: payload.brokerVault.accounts || []
                };
            }

            AppState.saveLocalOnly();
            App.refreshCurrentView();
        } finally {
            this.isApplyingCloud = false;
        }
    },

    // Update header sync indicator badge
    setStatus(newStatus) {
        this.status = newStatus;
        this.renderStatusBadge();
    },

    renderStatusBadge() {
        const badge = document.getElementById('cloud-sync-badge');
        if (!badge) return;

        if (this.status === 'synced') {
            badge.className = "hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[11px] font-semibold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 transition cursor-pointer";
            badge.innerHTML = `<i class="fas fa-cloud-check text-emerald-500"></i> <span>Synced</span>`;
            badge.title = "Auto-synced across all devices with this Google account. Click to sync now.";
            badge.onclick = () => this.forceSync();
        } else if (this.status === 'syncing') {
            badge.className = "hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[11px] font-semibold bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60 transition";
            badge.innerHTML = `<i class="fas fa-rotate fa-spin text-indigo-500"></i> <span>Syncing...</span>`;
            badge.title = "Syncing data across devices...";
            badge.onclick = null;
        } else {
            badge.className = "hidden";
            badge.onclick = null;
        }
    },

    // Initialize sync and real-time listener when a user logs in
    async initForUser(firebaseUser) {
        if (!firebaseUser) return;
        this.stop(false);
        this.setStatus('syncing');

        const docRef = db.collection('users').doc(firebaseUser.uid);

        try {
            const snap = await docRef.get();
            if (snap.exists && snap.data() && snap.data().payload) {
                // Existing cloud account -> pull cloud data onto this device
                const cloudData = snap.data();
                this.lastPushedAt = cloudData.clientUpdatedAt || 0;
                this.applyCloudPayload(cloudData.payload);
                this.setStatus('synced');
                if (window._freshGoogleLogin) {
                    App.showToast(`Synced data for ${firebaseUser.email}`, 'success');
                }
            } else {
                // First time using this Google account -> upload current data to cloud
                await this.writeDocNow(firebaseUser, AppState.data);
                this.setStatus('synced');
                if (window._freshGoogleLogin) {
                    App.showToast(`Account synced for ${firebaseUser.email}`, 'success');
                }
            }

            // Attach live listener so edits on any device update all devices with this account ID
            this.unsubscribe = docRef.onSnapshot((doc) => {
                if (!doc.exists || doc.metadata.hasPendingWrites) return;
                const cloudData = doc.data();
                if (!cloudData || !cloudData.payload) return;

                // Ignore echo of our own latest write
                if (cloudData.clientUpdatedAt && cloudData.clientUpdatedAt === this.lastPushedAt) {
                    this.setStatus('synced');
                    return;
                }

                this.lastPushedAt = cloudData.clientUpdatedAt || Date.now();
                this.applyCloudPayload(cloudData.payload);
                this.setStatus('synced');
                App.showToast('Synced latest changes from another device', 'info');
            }, (err) => {
                this.handleFirestoreError(err);
            });
        } catch (err) {
            this.handleFirestoreError(err);
        }
    },

    async writeDocNow(firebaseUser, data) {
        const docRef = db.collection('users').doc(firebaseUser.uid);
        const now = Date.now();
        this.lastPushedAt = now;
        await docRef.set({
            email: firebaseUser.email || '',
            displayName: firebaseUser.displayName || '',
            clientUpdatedAt: now,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
            payload: this.getSyncablePayload(data)
        });
    },

    // Debounced push whenever AppState.saveData() runs
    pushToCloud(immediate = false) {
        const user = auth.currentUser;
        if (!user || this.isApplyingCloud) return;

        this.setStatus('syncing');
        if (this.syncTimer) clearTimeout(this.syncTimer);

        const runPush = async () => {
            try {
                await this.writeDocNow(user, AppState.data);
                this.setStatus('synced');
            } catch (err) {
                this.handleFirestoreError(err);
            }
        };

        if (immediate) {
            runPush();
        } else {
            this.syncTimer = setTimeout(runPush, 400);
        }
    },

    async forceSync() {
        const user = auth.currentUser;
        if (!user) return;
        this.setStatus('syncing');
        try {
            await this.writeDocNow(user, AppState.data);
            this.setStatus('synced');
            App.showToast(`Synced to ${user.email}`, 'success');
        } catch (err) {
            this.handleFirestoreError(err);
        }
    },

    handleFirestoreError(err) {
        console.warn('[MY TRADE] Cloud sync error:', err && err.message ? err.message : err);
        this.setStatus('error');
    },

    stop(updateBadge = true) {
        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = null;
        }
        if (this.syncTimer) {
            clearTimeout(this.syncTimer);
            this.syncTimer = null;
        }
        if (updateBadge) {
            this.setStatus('signed-out');
        }
    }
};

// ── Firebase Auth Module ──────────────────────────────────────
const FirebaseAuth = {

    // Sign in with Google Popup
    signInWithGoogle() {
        return auth.signInWithPopup(googleProvider)
            .then((result) => {
                const user = result.user;
                console.log('[MY TRADE] Google Sign-in success:', user.displayName);
                analytics.logEvent('login', { method: 'Google' });
                return user;
            })
            .catch((error) => {
                console.error('[MY TRADE] Google Sign-in error:', error);

                if (error.code === 'auth/popup-closed-by-user') {
                    App.showToast('Sign-in cancelled.', 'info');
                } else if (error.code === 'auth/popup-blocked') {
                    App.showToast('Popup blocked! Redirecting to Google Sign-In...', 'warning');
                    auth.signInWithRedirect(googleProvider);
                } else {
                    App.showToast('Sign-in failed: ' + error.message, 'error');
                }
                return null;
            });
    },

    // Sign Out
    signOut() {
        CloudSync.stop();
        return auth.signOut().then(() => {
            console.log('[MY TRADE] User signed out.');
            analytics.logEvent('logout');
        });
    },

    // Listen to auth state changes (runs on every page load)
    listenAuthState() {
        CloudSync.renderStatusBadge();

        auth.onAuthStateChanged(async (firebaseUser) => {
            if (firebaseUser) {
                const lastUid = localStorage.getItem('mytrade_last_uid');
                // Isolate account data if signing into a different Google account ID
                if (lastUid && lastUid !== firebaseUser.uid) {
                    AppState.data = JSON.parse(JSON.stringify(DEFAULT_DATA));
                    App.refreshCurrentView();
                }
                localStorage.setItem('mytrade_last_uid', firebaseUser.uid);

                // User is signed in - update AppState
                AppState.data.user = {
                    isLoggedIn: true,
                    uid: firebaseUser.uid,
                    name: firebaseUser.displayName || 'Trader',
                    email: firebaseUser.email,
                    avatar: firebaseUser.photoURL || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=150&q=80',
                    role: 'Algo & Discretionary Trader',
                    provider: 'google.com'
                };
                AppState.saveLocalOnly();
                App.renderUserUI();
                App.closeModal('modal-google-auth');

                // Start Firestore cloud sync for this Google account ID across all devices
                await CloudSync.initForUser(firebaseUser);

                if (window._freshGoogleLogin) {
                    App.showToast(`Welcome, ${firebaseUser.displayName || 'Trader'}!`, 'success');
                    window._freshGoogleLogin = false;
                }
            } else {
                CloudSync.stop();
                if (AppState.data.user && AppState.data.user.isLoggedIn) {
                    AppState.data.user.isLoggedIn = false;
                    AppState.saveLocalOnly();
                    App.renderUserUI();
                    if (window._explicitSignOut) {
                        App.showToast('Signed out of Google account.', 'info');
                        window._explicitSignOut = false;
                    }
                }
            }
        });
    },

    // Get current user
    getCurrentUser() {
        return auth.currentUser;
    }
};
