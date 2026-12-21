import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getFirestore,
  initializeFirestore,
  connectFirestoreEmulator,
  memoryLocalCache,
  setLogLevel,
  doc,
  setDoc,
  deleteDoc,
  getDoc,
  getDocs,
  collection,
  onSnapshot,
  query,
  orderBy,
  limit,
  writeBatch,
  runTransaction,
  updateDoc,
  deleteField,
  FieldPath,
  SetOptions,
  Unsubscribe
} from 'firebase/firestore';
import {
  getAuth,
  connectAuthEmulator,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInAnonymously,
  signOut,
  sendPasswordResetEmail,
  sendEmailVerification,
  updatePassword,
  reload,
  User
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  ClassEconomyState,
  Student,
  Transaction,
  ShopItem,
  StockInfo,
  TeacherAccount,
  NewsArticle,
  ScheduledRoundScenario,
  Coupon,
  StudentRoundSnapshot,
  LiquidatedStockItem,
  StudentFineRewardRecord,
  FineRewardResultSummary
} from '../types';
import { deduplicateStudents } from './studentDeduplication';

/**
 * Strict integer currency helper: eliminates floating-point drift (e.g. 60545.539 -> 60546)
 */
export function toSafeInt(val: any, fallback: number = 0): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return Math.max(0, Math.round(fallback));
  return Math.max(0, Math.round(num));
}

/**
 * Strict fractional stock share sanitizer (up to 8 decimal places, zero below 1e-8)
 */
export function toSafeShares(val: any): number {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0.00000001) return 0;
  return parseFloat(num.toFixed(8));
}

export function sanitizeStockSharesMap(raw: any): Record<string, number> {
  if (!raw || typeof raw !== 'object') return {};
  const cleaned: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    const sh = toSafeShares(v);
    if (sh > 0) {
      cleaned[k] = sh;
    }
  }
  return cleaned;
}

/**
 * Deterministic anti-arbitrage stock math helpers:
 * - Buying rounds shares DOWN / cost UP so cash spent >= share value gained.
 * - Selling rounds return DOWN / shares deducted UP so cash received <= share value sold.
 */
export function calcBuySharesFromAmount(amount: number, price: number): number {
  const safeAmt = toSafeInt(amount, 0);
  if (safeAmt <= 0 || !Number.isFinite(price) || price <= 0) return 0;
  return toSafeShares(Math.floor((safeAmt / price) * 1e8 + 1e-9) / 1e8);
}

export function calcBuyCostFromShares(shares: number, price: number): number {
  const safeShares = toSafeShares(shares);
  if (safeShares <= 0 || !Number.isFinite(price) || price <= 0) return 0;
  return toSafeInt(Math.ceil(safeShares * price - 1e-6), 0);
}

export function calcSellReturnFromShares(shares: number, price: number): number {
  const safeShares = toSafeShares(shares);
  if (safeShares <= 0 || !Number.isFinite(price) || price <= 0) return 0;
  return toSafeInt(Math.floor(safeShares * price + 1e-6), 0);
}

export function calcSellSharesFromAmount(amount: number, price: number): number {
  const safeAmt = toSafeInt(amount, 0);
  if (safeAmt <= 0 || !Number.isFinite(price) || price <= 0) return 0;
  return toSafeShares(Math.ceil((safeAmt / price) * 1e8 - 1e-6) / 1e8);
}

// Initialize Firebase App (supports both VITE_ env variables and firebase-applet-config.json)
const fbConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || firebaseConfig.apiKey,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || firebaseConfig.authDomain,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || firebaseConfig.projectId,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || firebaseConfig.storageBucket,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || firebaseConfig.messagingSenderId,
  appId: import.meta.env.VITE_FIREBASE_APP_ID || firebaseConfig.appId,
};

// Suppress noisy Firestore SDK v12 internal Watch existence BloomFilterError warnings
setLogLevel('error');

const app = getApps().length > 0 ? getApp() : initializeApp(fbConfig);

// Initialize Firestore (default database or custom named database ID) with clean memory cache
const customDbId = import.meta.env.VITE_FIREBASE_PROJECT_ID
  ? (import.meta.env.VITE_FIRESTORE_DATABASE_ID || '(default)')
  : (import.meta.env.VITE_FIRESTORE_DATABASE_ID || firebaseConfig.firestoreDatabaseId);
const dbIdArg = customDbId && customDbId !== '(default)' ? customDbId : undefined;

let firestoreInstance;
try {
  firestoreInstance = initializeFirestore(
    app,
    { localCache: memoryLocalCache() },
    dbIdArg
  );
} catch {
  firestoreInstance = dbIdArg ? getFirestore(app, dbIdArg) : getFirestore(app);
}
export const db = firestoreInstance;

// Local testing only: set VITE_FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 to use the Firestore emulator
const emulatorHost = import.meta.env.VITE_FIRESTORE_EMULATOR_HOST as string | undefined;
if (emulatorHost) {
  const [host, port] = emulatorHost.split(':');
  try {
    connectFirestoreEmulator(db, host, Number(port) || 8080);
  } catch (e) {
    console.warn('Firestore emulator connect error:', e);
  }
}

// ============================================================================
// AUTHENTICATION (Firebase Auth: accounts live on the server, not in this browser)
// ============================================================================
export const auth = getAuth(app);
const authEmulatorHost = import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_HOST as string | undefined;
if (authEmulatorHost) {
  try {
    connectAuthEmulator(auth, `http://${authEmulatorHost}`, { disableWarnings: true });
  } catch (e) {
    console.warn('Auth emulator connect error:', e);
  }
}

/** The only super-admin account. It must sign in with Firebase Auth AND have a verified email. */
export const SUPER_ADMIN_EMAIL = 'skyhwg0516@gmail.com';
const TEACHER_ID_DOMAIN = 'teacher.kidsrich.app';

export function isSuperAdminUser(u: User | null | undefined): boolean {
  return !!u && !u.isAnonymous && (u.email || '').toLowerCase() === SUPER_ADMIN_EMAIL && !!u.emailVerified;
}

/** Login IDs that are not e-mail addresses are mapped to a stable internal e-mail for Firebase Auth. */
export function teacherAuthEmail(loginId: string): string {
  const clean = String(loginId || '').trim().toLowerCase();
  if (clean.includes('@')) return clean;
  if (/^[a-z0-9._-]+$/.test(clean)) return `${clean}@${TEACHER_ID_DOMAIN}`;
  const hex = Array.from(new TextEncoder().encode(clean)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `u${hex.slice(0, 60)}@${TEACHER_ID_DOMAIN}`;
}

export function isRealEmailLogin(loginId: string): boolean {
  const clean = String(loginId || '').trim().toLowerCase();
  return clean.includes('@') && !clean.endsWith('@' + TEACHER_ID_DOMAIN);
}

/** Firebase requires 6+ characters; older accounts may have shorter passwords, so pad deterministically. */
export function teacherAuthPassword(pw: string): string {
  const p = String(pw || '');
  return p.length >= 6 ? p : `kidsrich::${p}`;
}

export function authErrorMessage(err: any): string {
  const code = String(err?.code || '');
  if (code === 'auth/operation-not-allowed' || code === 'auth/admin-restricted-operation') {
    return 'Firebase 콘솔에서 로그인 방식(이메일/비밀번호, 익명)이 아직 켜져 있지 않습니다. 관리자에게 문의해 주세요.';
  }
  if (code === 'auth/too-many-requests') return '로그인 시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.';
  if (code === 'auth/network-request-failed') return '인터넷 연결을 확인해 주세요.';
  if (code === 'auth/email-already-in-use') return '이미 사용 중인 아이디(이메일)입니다. 로그인해 주세요.';
  if (code === 'auth/weak-password') return '비밀번호는 6자 이상으로 정해 주세요.';
  if (code === 'auth/invalid-email') return '아이디 또는 이메일 형식이 올바르지 않습니다.';
  if (code === 'auth/requires-recent-login') return '보안을 위해 로그아웃 후 다시 로그인한 뒤 비밀번호를 변경해 주세요.';
  return '아이디 또는 비밀번호가 일치하지 않습니다.';
}

function isBadCredential(err: any): boolean {
  const code = String(err?.code || '');
  return code === 'auth/invalid-credential' || code === 'auth/user-not-found' ||
    code === 'auth/wrong-password' || code === 'auth/invalid-login-credentials';
}

/** Wait until Firebase has restored the persisted session (if any). */
export function waitForAuthReady(): Promise<User | null> {
  return new Promise(resolve => {
    const unsub = onAuthStateChanged(auth, (u) => {
      unsub();
      resolve(u);
    });
  });
}

export async function signOutAll(): Promise<void> {
  try {
    await signOut(auth);
  } catch (e) {
    console.warn('signOut error:', e);
  }
}

/** Students use an anonymous session per browser; joining a class (PIN check) happens in Firestore rules. */
export async function ensureStudentAuth(): Promise<User> {
  const cur = auth.currentUser;
  if (cur && cur.isAnonymous) return cur;
  if (cur) await signOut(auth);
  const cred = await signInAnonymously(auth);
  return cred.user;
}

export interface TeacherProfile extends TeacherAccount {
  uid: string;
}

function profileFromAny(uid: string, data: any, loginIdFallback: string): TeacherProfile {
  return {
    uid,
    teacherId: String(data?.teacherId || loginIdFallback),
    name: String(data?.name || '선생님'),
    email: String(data?.email || loginIdFallback),
    schoolName: data?.schoolName || '',
    grade: data?.grade || '',
    classNum: data?.classNum || '',
    classCode: String(data?.classCode || ''),
    className: String(data?.className || '우리반'),
    createdAt: String(data?.createdAt || new Date().toISOString())
  };
}

export async function getTeacherProfile(uid: string): Promise<TeacherProfile | null> {
  if (!uid) return null;
  try {
    const snap = await getDoc(doc(db, 'teachers', uid));
    return snap.exists() ? profileFromAny(uid, snap.data(), '') : null;
  } catch (err) {
    console.warn('getTeacherProfile error:', err);
    return null;
  }
}

export async function saveTeacherProfile(profile: TeacherProfile): Promise<void> {
  const { password: _pw, ...rest } = profile as any;
  await setDoc(doc(db, 'teachers', profile.uid), cleanFirestoreData(rest), { merge: true });
}

/** Sets ownerUid on a legacy class doc that has none yet (works only while rules are open, or for the admin). */
async function claimLegacyClass(classCode: string, uid: string): Promise<void> {
  if (!classCode) return;
  try {
    const ref = doc(db, 'classes', classCode);
    const snap = await getDoc(ref);
    if (snap.exists() && !snap.data()?.ownerUid) {
      await setDoc(ref, { ownerUid: uid }, { merge: true });
    }
  } catch (err) {
    console.warn('claimLegacyClass error:', err);
  }
}

/** Removes the plaintext password from a legacy teacher doc (and the doc itself once migrated). */
async function retireLegacyTeacherDoc(legacyDocId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'teachers', legacyDocId));
  } catch (err) {
    console.warn('retireLegacyTeacherDoc error:', err);
  }
}

/** Legacy lookup (plaintext-password era). Returns the doc id too so it can be retired after migration. */
async function findLegacyTeacher(loginId: string): Promise<{ id: string; data: any } | null> {
  const clean = String(loginId || '').trim();
  if (!clean) return null;
  try {
    const candidates = [clean.replace(/[@.]/g, '_'), clean, clean.toLowerCase().replace(/[@.]/g, '_')];
    for (const id of candidates) {
      const snap = await getDoc(doc(db, 'teachers', id));
      if (snap.exists() && snap.data()?.password !== undefined) return { id, data: snap.data() };
    }
  } catch (err) {
    // permission-denied once the secure rules are published: legacy accounts must be migrated by the admin
  }
  return null;
}

export async function signInTeacherAccount(
  loginId: string,
  password: string
): Promise<{ ok: boolean; profile?: TeacherProfile; error?: string }> {
  const id = String(loginId || '').trim();
  if (!id || !password) return { ok: false, error: '아이디와 비밀번호를 모두 입력해 주세요.' };
  const email = teacherAuthEmail(id);
  const authPw = teacherAuthPassword(password);
  try {
    if (auth.currentUser) await signOut(auth);
    const cred = await signInWithEmailAndPassword(auth, email, authPw);
    let profile = await getTeacherProfile(cred.user.uid);
    if (!profile) {
      // Account exists but profile missing (e.g. created in the console): rebuild from legacy data if any
      const legacy = await findLegacyTeacher(id);
      profile = profileFromAny(cred.user.uid, legacy?.data || { teacherId: id, email: id }, id);
      await saveTeacherProfile(profile);
      if (legacy) {
        await claimLegacyClass(profile.classCode, cred.user.uid);
        await retireLegacyTeacherDoc(legacy.id);
      }
    }
    return { ok: true, profile };
  } catch (err: any) {
    if (!isBadCredential(err)) return { ok: false, error: authErrorMessage(err) };
  }

  // First login after the security upgrade: migrate a legacy (plaintext) account if the password matches
  const legacy = await findLegacyTeacher(id);
  if (!legacy) return { ok: false, error: '아이디 또는 비밀번호가 일치하지 않습니다.' };
  const legacyPw = String(legacy.data?.password ?? '');
  if (!legacyPw || legacyPw !== password) {
    return { ok: false, error: '아이디 또는 비밀번호가 일치하지 않습니다.' };
  }
  try {
    const cred = await createUserWithEmailAndPassword(auth, email, authPw);
    const profile = profileFromAny(cred.user.uid, legacy.data, id);
    await saveTeacherProfile(profile);
    await claimLegacyClass(profile.classCode, cred.user.uid);
    await retireLegacyTeacherDoc(legacy.id);
    return { ok: true, profile };
  } catch (err: any) {
    return { ok: false, error: authErrorMessage(err) };
  }
}

export async function createTeacherAccount(
  loginId: string,
  password: string,
  fields: Omit<TeacherAccount, 'teacherId' | 'email' | 'createdAt' | 'password'> & { email?: string }
): Promise<{ ok: boolean; profile?: TeacherProfile; error?: string }> {
  const id = String(loginId || '').trim();
  if (!id) return { ok: false, error: '아이디 또는 이메일을 입력해 주세요.' };
  if (String(password || '').length < 6) return { ok: false, error: '비밀번호는 6자 이상으로 정해 주세요.' };
  if ((await findLegacyTeacher(id))) {
    return { ok: false, error: '이미 등록된 아이디입니다. [교사 로그인]에서 기존 비밀번호로 로그인해 주세요.' };
  }
  try {
    if (auth.currentUser) await signOut(auth);
    const cred = await createUserWithEmailAndPassword(auth, teacherAuthEmail(id), password);
    const profile: TeacherProfile = {
      ...fields,
      uid: cred.user.uid,
      teacherId: id,
      email: fields.email || id,
      createdAt: new Date().toISOString()
    } as TeacherProfile;
    await saveTeacherProfile(profile);
    return { ok: true, profile };
  } catch (err: any) {
    return { ok: false, error: authErrorMessage(err) };
  }
}

export async function changeOwnPassword(newPassword: string): Promise<{ ok: boolean; error?: string }> {
  const u = auth.currentUser;
  if (!u || u.isAnonymous) return { ok: false, error: '로그인 상태가 아닙니다.' };
  if (String(newPassword || '').length < 6) return { ok: false, error: '비밀번호는 6자 이상으로 정해 주세요.' };
  try {
    await updatePassword(u, newPassword);
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: authErrorMessage(err) };
  }
}

export async function sendTeacherPasswordReset(loginId: string): Promise<{ ok: boolean; message: string }> {
  const id = String(loginId || '').trim();
  if (!isRealEmailLogin(id)) {
    return {
      ok: false,
      message: '이메일이 아닌 아이디로 가입한 계정은 비밀번호 재설정 메일을 받을 수 없습니다. 통합 관리자에게 문의해 주세요.'
    };
  }
  try {
    await sendPasswordResetEmail(auth, id.toLowerCase());
  } catch (err: any) {
    if (String(err?.code || '') === 'auth/invalid-email') return { ok: false, message: authErrorMessage(err) };
    // Do not reveal whether the account exists
  }
  return { ok: true, message: `${id} 주소로 비밀번호 재설정 메일을 보냈습니다. (가입된 계정인 경우) 메일의 링크에서 새 비밀번호를 정해 주세요.` };
}

/**
 * Super-admin sign in. First time: creates the Firebase account and sends a verification e-mail.
 * Admin rights (in the app and in the Firestore rules) only apply once the e-mail is verified.
 */
export async function signInSuperAdmin(
  email: string,
  password: string
): Promise<{ ok: boolean; error?: string; info?: string }> {
  const clean = String(email || '').trim().toLowerCase();
  if (clean !== SUPER_ADMIN_EMAIL) return { ok: false, error: '통합 관리자 계정이 아닙니다.' };
  if (!password) return { ok: false, error: '비밀번호를 입력해 주세요.' };
  try {
    if (auth.currentUser) await signOut(auth);
    let user: User;
    try {
      user = (await signInWithEmailAndPassword(auth, clean, password)).user;
    } catch (err: any) {
      if (!isBadCredential(err)) return { ok: false, error: authErrorMessage(err) };
      try {
        user = (await createUserWithEmailAndPassword(auth, clean, password)).user;
      } catch (createErr: any) {
        if (String(createErr?.code) === 'auth/email-already-in-use') {
          return { ok: false, error: '비밀번호가 일치하지 않습니다. 잊으셨다면 [재설정 메일 받기]를 눌러 주세요.' };
        }
        return { ok: false, error: authErrorMessage(createErr) };
      }
    }
    await reload(user);
    if (!user.emailVerified) {
      try { await sendEmailVerification(user); } catch (e) { /* already sent recently */ }
      await signOut(auth);
      return {
        ok: false,
        info: `${clean} 로 인증 메일을 보냈습니다. 메일의 링크를 누른 뒤 다시 로그인해 주세요. (최초 1회)`
      };
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: authErrorMessage(err) };
  }
}

export async function sendSuperAdminPasswordReset(): Promise<string> {
  try {
    await sendPasswordResetEmail(auth, SUPER_ADMIN_EMAIL);
  } catch (e) { /* ignore */ }
  return `${SUPER_ADMIN_EMAIL} 로 비밀번호 재설정 메일을 보냈습니다.`;
}

/**
 * Super-admin: migrate every legacy teacher (plaintext password in Firestore) to a Firebase Auth account
 * with the SAME login ID and password, give their class an owner, migrate the class PINs, and delete the
 * plaintext password. Uses a secondary Auth instance so the admin stays signed in.
 */
export async function migrateAllLegacyTeachersAsAdmin(): Promise<{ migrated: string[]; failed: string[] }> {
  const migrated: string[] = [];
  const failed: string[] = [];
  if (!isSuperAdminUser(auth.currentUser)) return { migrated, failed: ['통합 관리자로 로그인해야 합니다.'] };

  const secondaryApp = getApps().find(a => a.name === 'kidsrich-migrator') || initializeApp(fbConfig, 'kidsrich-migrator');
  const secondaryAuth = getAuth(secondaryApp);
  if (authEmulatorHost) {
    try { connectAuthEmulator(secondaryAuth, `http://${authEmulatorHost}`, { disableWarnings: true }); } catch (e) { /* already */ }
  }

  const snap = await getDocs(collection(db, 'teachers'));
  const legacyDocs: Array<{ id: string; data: any }> = [];
  snap.forEach(d => {
    const data = d.data();
    if (data && data.password !== undefined) legacyDocs.push({ id: d.id, data });
  });

  for (const legacy of legacyDocs) {
    const loginId = String(legacy.data.email || legacy.data.teacherId || legacy.id).trim();
    const label = `${legacy.data.name || '선생님'} (${loginId})`;
    const pw = String(legacy.data.password ?? '');
    if (!pw) {
      failed.push(`${label}: 비밀번호가 비어 있는 계정이라 이전할 수 없습니다. 선생님께 새로 가입하도록 안내해 주세요.`);
      continue;
    }
    try {
      const email = teacherAuthEmail(loginId);
      const authPw = teacherAuthPassword(pw);
      let uid: string;
      try {
        uid = (await createUserWithEmailAndPassword(secondaryAuth, email, authPw)).user.uid;
      } catch (err: any) {
        if (String(err?.code) !== 'auth/email-already-in-use') throw err;
        uid = (await signInWithEmailAndPassword(secondaryAuth, email, authPw)).user.uid;
      }
      await signOut(secondaryAuth);
      const profile = profileFromAny(uid, legacy.data, loginId);
      await saveTeacherProfile(profile);
      if (profile.classCode) {
        const classRef = doc(db, 'classes', profile.classCode);
        const classSnap = await getDoc(classRef);
        if (classSnap.exists() && !classSnap.data()?.ownerUid) {
          await setDoc(classRef, { ownerUid: uid }, { merge: true });
        }
        if (classSnap.exists()) await migrateClassPinsToSecrets(profile.classCode);
      }
      await deleteDoc(doc(db, 'teachers', legacy.id));
      migrated.push(label);
    } catch (err: any) {
      try { await signOut(secondaryAuth); } catch (e) { /* ignore */ }
      failed.push(`${label}: ${authErrorMessage(err)}`);
    }
  }
  return { migrated, failed };
}

/** Super-admin: issue a new teacher account (Firebase Auth) without signing the admin out. */
export async function adminCreateTeacherAccount(
  loginId: string,
  password: string,
  fields: Omit<TeacherAccount, 'teacherId' | 'createdAt' | 'password' | 'uid'>
): Promise<{ ok: boolean; profile?: TeacherProfile; error?: string }> {
  if (!isSuperAdminUser(auth.currentUser)) return { ok: false, error: '통합 관리자로 로그인해야 합니다.' };
  if (String(password || '').length < 6) return { ok: false, error: '비밀번호는 6자 이상이어야 합니다.' };
  const secondaryApp = getApps().find(a => a.name === 'kidsrich-migrator') || initializeApp(fbConfig, 'kidsrich-migrator');
  const secondaryAuth = getAuth(secondaryApp);
  if (authEmulatorHost) {
    try { connectAuthEmulator(secondaryAuth, `http://${authEmulatorHost}`, { disableWarnings: true }); } catch (e) { /* already */ }
  }
  try {
    const cred = await createUserWithEmailAndPassword(secondaryAuth, teacherAuthEmail(loginId), password);
    await signOut(secondaryAuth);
    const profile: TeacherProfile = {
      ...fields,
      uid: cred.user.uid,
      teacherId: loginId.trim(),
      createdAt: new Date().toISOString()
    } as TeacherProfile;
    await saveTeacherProfile(profile);
    return { ok: true, profile };
  } catch (err: any) {
    try { await signOut(secondaryAuth); } catch (e) { /* ignore */ }
    return { ok: false, error: authErrorMessage(err) };
  }
}

// ============================================================================
// STUDENT CLASS MEMBERSHIP (PIN verified by Firestore security rules)
// ============================================================================

/**
 * Joins the class as `studentId` by writing `classes/{code}/members/{uid}` with the typed PIN.
 * The security rules accept the write only if the PIN matches the teacher-only secret, so a wrong PIN
 * is rejected by the server even if someone edits this code in the browser.
 */
export async function joinClassAsStudent(
  classCode: string,
  studentId: string,
  pin: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const user = await ensureStudentAuth();
    // Before the secure rules are published, secrets are still readable: verify here as well.
    try {
      const sec = await getDoc(secretRef(classCode, studentId));
      if (sec.exists()) {
        if (String(sec.data()?.pin ?? '') !== pin) return { ok: false, error: 'PIN_MISMATCH' };
      } else {
        const st = await getDoc(doc(db, 'classes', classCode, 'students', studentId));
        const legacyPin = st.exists() && st.data()?.pin !== undefined ? String(st.data()!.pin) : '1234';
        if (legacyPin !== pin) return { ok: false, error: 'PIN_MISMATCH' };
      }
    } catch (e) {
      // permission-denied after the rules are published: the rules below do the check
    }
    await setDoc(doc(db, 'classes', classCode, 'members', user.uid), {
      studentId,
      pin,
      joinedAt: Date.now()
    });
    return { ok: true };
  } catch (err: any) {
    if (String(err?.code || '') === 'permission-denied') return { ok: false, error: 'PIN_MISMATCH' };
    console.warn('joinClassAsStudent error:', err);
    return { ok: false, error: authErrorMessage(err) };
  }
}

/** Which student this browser's anonymous session is joined as (null if not joined). */
export async function getMyStudentMembership(classCode: string): Promise<string | null> {
  const u = auth.currentUser;
  if (!u || !classCode) return null;
  try {
    const snap = await getDoc(doc(db, 'classes', classCode, 'members', u.uid));
    return snap.exists() ? String(snap.data()?.studentId || '') || null : null;
  } catch {
    return null;
  }
}

// Firestore Quota and error backoff guard
let quotaExceededUntil = 0;

export function isFirestoreQuotaExceeded(): boolean {
  return Date.now() < quotaExceededUntil;
}

export function markQuotaExceeded(cooldownMs: number = 25000) {
  quotaExceededUntil = Date.now() + cooldownMs;
  try {
    sessionStorage.setItem('kidsrich_quota_exceeded', String(quotaExceededUntil));
  } catch (e) {}
}

export function checkAndHandleFirestoreError(err: any): boolean {
  if (!err) return false;
  const msg = String(err?.message || '');
  const code = String(err?.code || '');
  if (code === 'resource-exhausted' || msg.includes('Quota limit exceeded') || msg.includes('quota metric')) {
    markQuotaExceeded();
    return true;
  }
  return false;
}

// Restore quota flag from sessionStorage if set previously
try {
  const savedUntil = sessionStorage.getItem('kidsrich_quota_exceeded');
  if (savedUntil && Number(savedUntil) > Date.now()) {
    quotaExceededUntil = Number(savedUntil);
  }
} catch (e) {}

/**
 * Recursively removes all undefined fields from objects and arrays for Firestore compatibility.
 * Google Firestore SDK throws an error if any field in an object or nested array is `undefined`.
 */
export function cleanFirestoreData<T>(data: T): T {
  if (data === undefined) {
    return null as any;
  }
  if (data === null || typeof data !== 'object') {
    return data;
  }
  if (Array.isArray(data)) {
    return data
      .filter((item) => item !== undefined)
      .map((item) => cleanFirestoreData(item)) as any;
  }
  const cleaned: Record<string, any> = {};
  for (const [key, value] of Object.entries(data as Record<string, any>)) {
    if (value !== undefined) {
      cleaned[key] = cleanFirestoreData(value);
    }
  }
  return cleaned as T;
}

/**
 * Builds SetOptions using top-level FieldPaths so nested maps (especially `stockShares`)
 * are REPLACED in full instead of deep-merged (which would retain deleted/sold-out keys),
 * while still preserving any omitted top-level fields (like `isOnline`, `lastSeen`, `lastActive`).
 */
export function getReplaceTopLevelMergeOptions(cleaned: Record<string, any>): SetOptions {
  const keys = Object.keys(cleaned || {});
  if (keys.length === 0) return { merge: true };
  return { mergeFields: keys.map((k) => new FieldPath(k)) };
}

/** Deterministic JSON (sorted keys) so we can tell whether a value really changed. */
function stableStringify(v: any): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

function isEmptyDefault(v: any): boolean {
  if (v === 0 || v === '' || v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}

/** Fields a balance transaction may change. Identity / PIN / settlement markers are never rewritten. */
const TX_BALANCE_KEYS: (keyof Student)[] = [
  'cash', 'savings', 'debt', 'stockShares', 'couponsOwned', 'recentActivity', 'balanceVersion', 'updatedAtMs', 'roundHistory'
];

/**
 * Builds the full document for `tx.set(ref, doc)`: starts from the LIVE raw document and overwrites only the
 * balance fields whose values actually changed. Unchanged fields keep their exact stored value, which keeps
 * the Firestore security rules' "affected keys" checks precise (e.g. a transfer only touches the receiver's cash).
 */
function buildFullStudentDocForTx(rawExisting: Record<string, any> | undefined, updated: Student): Record<string, any> {
  if (!rawExisting || typeof rawExisting !== 'object') {
    const { pin: _p, showPin: _s, ...rest } = updated as any;
    return cleanFirestoreData({ ...rest, stockShares: sanitizeStockSharesMap(updated.stockShares) });
  }
  const base: Record<string, any> = { ...rawExisting };
  for (const key of TX_BALANCE_KEYS) {
    let next: any = (updated as any)[key];
    if (next === undefined) continue;
    if (key === 'stockShares') next = sanitizeStockSharesMap(next);
    next = cleanFirestoreData(next);
    const prev = rawExisting[key as string];
    if (prev === undefined && isEmptyDefault(next)) continue;
    if (key === 'stockShares' && stableStringify(sanitizeStockSharesMap(prev)) === stableStringify(next)) {
      // Equal after sanitizing: still rewrite only if the stored map had dust/zero keys to clean up
      if (stableStringify(prev) === stableStringify(next)) continue;
    } else if (stableStringify(prev) === stableStringify(next)) {
      continue;
    }
    base[key as string] = next;
  }
  return base;
}

/** Separates the PIN (stored only in the teacher-only `secrets` sub-collection) from the public student doc. */
function splitStudentPin(student: Partial<Student> & Record<string, any>): { docData: Record<string, any>; pin?: string } {
  const { pin, showPin: _showPin, ...rest } = student as any;
  const cleanPin = pin !== undefined && pin !== null && String(pin).trim() !== '' ? String(pin).trim() : undefined;
  return { docData: rest, pin: cleanPin };
}

function secretRef(classCode: string, studentId: string) {
  return doc(db, 'classes', classCode, 'secrets', studentId);
}

/**
 * Save complete class settings and market metadata to Firestore (does NOT overwrite student presence)
 */
export async function syncClassToFirestore(state: ClassEconomyState, opts?: { ownerUid?: string }) {
  if (!state.classCode) return;
  try {
    const classDocRef = doc(db, 'classes', state.classCode);
    // ownerUid is only written when the class has no owner yet (never steals an existing class)
    let ownerToSet: string | undefined;
    if (opts?.ownerUid) {
      try {
        const existing = await getDoc(classDocRef);
        if (!existing.exists() || !existing.data()?.ownerUid) ownerToSet = opts.ownerUid;
      } catch {
        ownerToSet = opts.ownerUid;
      }
    }
    const payload = cleanFirestoreData({
      ...(ownerToSet ? { ownerUid: ownerToSet } : {}),
      classCode: state.classCode,
      className: state.className || '우리반',
      teacherName: state.teacherName || '',
      teacherEmail: state.teacherEmail || '',
      currencyUnit: state.currencyUnit || '원',
      language: state.language || 'ko',
      currentRound: state.currentRound || 1,
      totalRounds: state.totalRounds || 10,
      isTradingFrozen: !!state.isTradingFrozen,
      isLeaderboardPublic: state.isLeaderboardPublic !== undefined ? !!state.isLeaderboardPublic : true,
      depositInterestRate: state.depositInterestRate || 5.0,
      newsMessage: state.newsMessage || '',
      newsArticles: state.newsArticles || [],
      scheduledScenarios: state.scheduledScenarios || [],
      stocks: state.stocks || [],
      shopItems: state.shopItems || [],
      updatedAt: new Date().toISOString()
    });
    await setDoc(classDocRef, payload, getReplaceTopLevelMergeOptions(payload));
  } catch (err) {
    console.warn('Firestore syncClass error:', err);
  }
}

/**
 * Check if a classCode already exists in Firestore (prevents multi-teacher class code collisions)
 */
export async function isClassCodeTakenInFirestore(classCode: string): Promise<boolean> {
  if (!classCode || isFirestoreQuotaExceeded()) return false;
  try {
    const snap = await getDoc(doc(db, 'classes', classCode));
    return snap.exists();
  } catch (err) {
    checkAndHandleFirestoreError(err);
    return false;
  }
}

/**
 * Save a single (usually brand-new) student. The PIN goes to the teacher-only secrets doc.
 */
export async function syncStudentToFirestore(classCode: string, student: Student) {
  if (!classCode || !student || !student.id) return;
  try {
    const { docData, pin } = splitStudentPin(student);
    const batch = writeBatch(db);
    batch.set(doc(db, 'classes', classCode, 'students', student.id), cleanFirestoreData({
      ...docData,
      stockShares: sanitizeStockSharesMap(student.stockShares)
    }));
    if (pin) batch.set(secretRef(classCode, student.id), { pin }, { merge: true });
    await batch.commit();
  } catch (err) {
    console.warn('Firestore syncStudent error:', err);
  }
}

/**
 * Save student profile changes from teacher without overwriting student online status
 */
export async function syncStudentProfileFromTeacher(classCode: string, student: Student) {
  if (!classCode || !student || !student.id) return;
  try {
    const { isOnline, lastSeen, lastActive, ...profileData } = student;
    const { docData, pin } = splitStudentPin(profileData);
    const cleaned = cleanFirestoreData({
      ...docData,
      stockShares: sanitizeStockSharesMap(profileData.stockShares)
    });
    const batch = writeBatch(db);
    batch.set(doc(db, 'classes', classCode, 'students', student.id), cleaned, getReplaceTopLevelMergeOptions(cleaned));
    if (pin) batch.set(secretRef(classCode, student.id), { pin }, { merge: true });
    await batch.commit();
  } catch (err) {
    console.warn('Firestore syncStudentProfileFromTeacher error:', err);
  }
}

/**
 * Targeted non-financial update (PIN, coupons, name, number, roundHistory).
 * NEVER overwrites live cash, savings, debt, stockShares, or balanceVersion!
 * A `pin` value is written to the secrets doc, never to the public student doc.
 */
export async function syncStudentNonBalanceFieldsFromTeacher(
  classCode: string,
  studentId: string,
  fields: Partial<Pick<Student, 'pin' | 'isPinChanged' | 'pinResetRequested' | 'couponsOwned' | 'number' | 'name' | 'recentActivity' | 'roundHistory'>>
): Promise<boolean> {
  if (!classCode || !studentId) return false;
  try {
    const { docData, pin } = splitStudentPin(fields);
    const batch = writeBatch(db);
    if (pin) batch.set(secretRef(classCode, studentId), { pin }, { merge: true });
    batch.set(
      doc(db, 'classes', classCode, 'students', studentId),
      cleanFirestoreData({ ...docData, updatedAtMs: Date.now() }),
      { merge: true }
    );
    await batch.commit();
    return true;
  } catch (err) {
    console.warn('Firestore syncStudentNonBalanceFieldsFromTeacher error:', err);
    return false;
  }
}

/**
 * Save multiple student profiles atomically in a Firestore Batch without overwriting presence
 */
export async function syncMultipleStudentProfilesFromTeacher(classCode: string, students: Student[]) {
  if (!classCode || !students || students.length === 0) return;
  try {
    const chunkSize = 200; // up to 2 writes per student (profile + PIN secret)
    for (let i = 0; i < students.length; i += chunkSize) {
      const chunk = students.slice(i, i + chunkSize);
      const batch = writeBatch(db);
      chunk.forEach((student) => {
        if (!student.id) return;
        const { isOnline, lastSeen, lastActive, ...profileData } = student;
        const { docData, pin } = splitStudentPin(profileData);
        const cleaned = cleanFirestoreData({
          ...docData,
          stockShares: sanitizeStockSharesMap(profileData.stockShares)
        });
        batch.set(doc(db, 'classes', classCode, 'students', student.id), cleaned, getReplaceTopLevelMergeOptions(cleaned));
        if (pin) batch.set(secretRef(classCode, student.id), { pin }, { merge: true });
      });
      await batch.commit();
    }
  } catch (err) {
    console.warn('Firestore syncMultipleStudentProfilesFromTeacher error:', err);
  }
}

/**
 * Save multiple non-financial updates (e.g. bulk PIN reset, student renumbering, coupon confirmations)
 * without overwriting live cash, savings, debt, or stockShares.
 */
export async function syncMultipleStudentNonBalanceFieldsFromTeacher(
  classCode: string,
  updates: Array<{
    studentId: string;
    fields: Partial<Pick<Student, 'pin' | 'isPinChanged' | 'pinResetRequested' | 'couponsOwned' | 'number' | 'name' | 'recentActivity'>>;
  }>
) {
  if (!classCode || !updates || updates.length === 0) return;
  try {
    const chunkSize = 200;
    const nowMs = Date.now();
    for (let i = 0; i < updates.length; i += chunkSize) {
      const chunk = updates.slice(i, i + chunkSize);
      const batch = writeBatch(db);
      chunk.forEach(({ studentId, fields }) => {
        if (!studentId) return;
        const { docData, pin } = splitStudentPin(fields);
        if (pin) batch.set(secretRef(classCode, studentId), { pin }, { merge: true });
        batch.set(doc(db, 'classes', classCode, 'students', studentId), cleanFirestoreData({ ...docData, updatedAtMs: nowMs }), { merge: true });
      });
      await batch.commit();
    }
  } catch (err) {
    console.warn('Firestore syncMultipleStudentNonBalanceFieldsFromTeacher error:', err);
  }
}

/**
 * Save multiple students to Firestore in a batch (e.g. bulk add, initial seed, backup restore)
 */
export async function saveMultipleStudentsToFirestore(classCode: string, students: Student[]) {
  if (!classCode || !students || students.length === 0) return;
  try {
    const chunkSize = 200;
    for (let i = 0; i < students.length; i += chunkSize) {
      const chunk = students.slice(i, i + chunkSize);
      const batch = writeBatch(db);
      chunk.forEach((student) => {
        const { docData, pin } = splitStudentPin(student);
        batch.set(doc(db, 'classes', classCode, 'students', student.id), cleanFirestoreData({
          ...docData,
          stockShares: sanitizeStockSharesMap(student.stockShares)
        }));
        if (pin) batch.set(secretRef(classCode, student.id), { pin }, { merge: true });
      });
      await batch.commit();
    }
  } catch (err) {
    console.warn('Firestore saveMultipleStudents error:', err);
  }
}

/** Teacher-only: read every student's PIN for this class. */
export async function getClassStudentPins(classCode: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!classCode) return out;
  try {
    const snap = await getDocs(collection(db, 'classes', classCode, 'secrets'));
    snap.forEach(d => {
      const pin = d.data()?.pin;
      if (pin !== undefined && pin !== null && String(pin) !== '') out[d.id] = String(pin);
    });
  } catch (err) {
    console.warn('getClassStudentPins error:', err);
  }
  return out;
}

/**
 * Teacher-only one-time migration: moves legacy `pin` fields out of the public student documents
 * into `classes/{code}/secrets/{studentId}` and gives PIN-less students the default 1234.
 * Returns the resulting PIN map so the teacher UI can keep showing PINs.
 */
export async function migrateClassPinsToSecrets(classCode: string): Promise<Record<string, string>> {
  const pins = await getClassStudentPins(classCode);
  try {
    const studentsSnap = await getDocs(collection(db, 'classes', classCode, 'students'));
    const ops: Array<{ id: string; legacyPin?: string }> = [];
    studentsSnap.forEach(d => {
      const raw = d.data() || {};
      const hasLegacy = raw.pin !== undefined && raw.pin !== null;
      if (hasLegacy || !pins[d.id]) {
        ops.push({ id: d.id, legacyPin: hasLegacy ? String(raw.pin).trim() : undefined });
      }
    });
    for (let i = 0; i < ops.length; i += 200) {
      const batch = writeBatch(db);
      ops.slice(i, i + 200).forEach(({ id, legacyPin }) => {
        if (!pins[id]) {
          pins[id] = legacyPin || '1234';
          batch.set(secretRef(classCode, id), { pin: pins[id] }, { merge: true });
        }
        if (legacyPin !== undefined) {
          batch.update(doc(db, 'classes', classCode, 'students', id), { pin: deleteField() });
        }
      });
      await batch.commit();
    }
  } catch (err) {
    console.warn('migrateClassPinsToSecrets error:', err);
  }
  return pins;
}

/**
 * Helper to ensure student object integrity from Firestore
 */
export function sanitizeFirestoreStudent(data: any, docId: string): Student {
  const num = Number(data?.number ?? 1);
  const parsedCash = data?.cash !== undefined && data?.cash !== null ? toSafeInt(data.cash, 30000) : 30000;
  const parsedSavings = data?.savings !== undefined && data?.savings !== null ? toSafeInt(data.savings, 0) : 0;
  const parsedDebt = data?.debt !== undefined && data?.debt !== null ? toSafeInt(data.debt, 0) : 0;

  return {
    id: String(data?.id || docId),
    number: isNaN(num) ? 1 : num,
    name: String(data?.name || '학생'),
    username: data?.username || `student_${String(isNaN(num) ? 1 : num).padStart(2, '0')}`,
    pin: data?.pin !== undefined && data?.pin !== null ? String(data.pin) : '',
    cash: parsedCash,
    savings: parsedSavings,
    debt: parsedDebt,
    stockShares: sanitizeStockSharesMap(data?.stockShares),
    couponsOwned: Array.isArray(data?.couponsOwned) ? data.couponsOwned : [],
    roundHistory: Array.isArray(data?.roundHistory)
      ? data.roundHistory
      : (data?.roundHistory && typeof data?.roundHistory === 'object' ? Object.values(data.roundHistory) : undefined),
    balanceVersion: typeof data?.balanceVersion === 'number' && Number.isFinite(data.balanceVersion) ? data.balanceVersion : 0,
    updatedAtMs: typeof data?.updatedAtMs === 'number' && Number.isFinite(data.updatedAtMs) ? data.updatedAtMs : 0,
    isPinChanged: Boolean(data?.isPinChanged),
    isOnline: Boolean(data?.isOnline || false),
    pinResetRequested: Boolean(data?.pinResetRequested),
    recentActivity: String(data?.recentActivity || '계정 준비됨'),
    lastActive: String(data?.lastActive || '최근 접속')
  };
}

/**
 * Fetch all students of a class directly from Firestore.
 * Automatically deduplicates records (e.g. 1~5 duplicates) and purges redundant documents.
 */
export async function getStudentsFromFirestore(classCode: string): Promise<Student[]> {
  if (!classCode) return [];
  if (isFirestoreQuotaExceeded()) {
    return [];
  }
  try {
    const studentsColRef = collection(db, 'classes', classCode, 'students');
    const querySnap = await getDocs(studentsColRef);
    const list: Student[] = [];
    querySnap.forEach((d) => {
      list.push(sanitizeFirestoreStudent(d.data(), d.id));
    });

    const { unique, duplicateIds } = deduplicateStudents(list);

    // If duplicate student documents exist in Firestore (such as duplicate 1~5 docs), delete them from Firestore in background
    if (duplicateIds.length > 0) {
      console.info(`[KidsRich] Found ${duplicateIds.length} duplicate student documents in Firestore for class ${classCode}. Purging duplicates...`);
      deleteMultipleStudentsFromFirestore(classCode, duplicateIds).catch(err => {
        console.warn('Background cleanup of duplicate students in Firestore failed:', err);
      });
    }

    return unique;
  } catch (err) {
    if (checkAndHandleFirestoreError(err)) {
      console.info('Firestore read quota exceeded; using local cache for students.');
    } else {
      console.warn('Firestore getStudents error:', err);
    }
    return [];
  }
}

/**
 * Fetch a single student's document from Firestore (1 read only).
 * Ultra-efficient for student devices to sync their own balance, interest, and round snapshot without loading all 26 students.
 */
export async function getSingleStudentFromFirestore(classCode: string, studentId: string): Promise<Student | null> {
  if (!classCode || !studentId) return null;
  if (isFirestoreQuotaExceeded()) return null;
  try {
    const studentRef = doc(db, 'classes', classCode, 'students', studentId);
    const snap = await getDoc(studentRef);
    if (snap.exists()) {
      return sanitizeFirestoreStudent(snap.data(), snap.id);
    }
    return null;
  } catch (err) {
    if (checkAndHandleFirestoreError(err)) {
      console.info('Firestore read quota exceeded; using local cache for single student.');
    } else {
      console.warn('Firestore getSingleStudent error:', err);
    }
    return null;
  }
}

/**
 * Delete student document from Firestore
 */
export async function deleteStudentFromFirestore(classCode: string, studentId: string): Promise<boolean> {
  if (!classCode || !studentId) return false;
  try {
    const studentRef = doc(db, 'classes', classCode, 'students', studentId);
    await deleteDoc(studentRef);
    return true;
  } catch (err) {
    console.warn('Firestore deleteStudent error:', err);
    return false;
  }
}

/**
 * Delete multiple students from Firestore in a batch (handles chunking up to 400 docs per batch)
 */
export async function deleteMultipleStudentsFromFirestore(classCode: string, studentIds: string[]): Promise<boolean> {
  if (!classCode || !studentIds || studentIds.length === 0) return false;
  try {
    const chunkSize = 400;
    for (let i = 0; i < studentIds.length; i += chunkSize) {
      const chunk = studentIds.slice(i, i + chunkSize);
      const batch = writeBatch(db);
      chunk.forEach(id => {
        if (!id) return;
        const studentRef = doc(db, 'classes', classCode, 'students', id);
        batch.delete(studentRef);
      });
      await batch.commit();
    }
    return true;
  } catch (err) {
    console.warn('Firestore deleteMultipleStudents error:', err);
    return false;
  }
}

/**
 * Clear all students in a class collection from Firestore
 */
export async function clearAllStudentsFromFirestore(classCode: string) {
  if (!classCode) return;
  if (isFirestoreQuotaExceeded()) return;
  try {
    const studentsColRef = collection(db, 'classes', classCode, 'students');
    const querySnap = await getDocs(studentsColRef);
    if (querySnap.empty) return;
    const batch = writeBatch(db);
    querySnap.forEach(d => {
      batch.delete(d.ref);
    });
    await batch.commit();
  } catch (err) {
    if (!checkAndHandleFirestoreError(err)) {
      console.warn('Firestore clearAllStudents error:', err);
    }
  }
}

/**
 * Fetch complete class settings and market data directly from Firestore
 */
export async function getClassFromFirestore(classCode: string): Promise<Partial<ClassEconomyState> | null> {
  if (!classCode) return null;
  if (isFirestoreQuotaExceeded()) return null;
  try {
    const classDocRef = doc(db, 'classes', classCode);
    const snap = await getDoc(classDocRef);
    if (snap.exists()) {
      return snap.data() as Partial<ClassEconomyState>;
    }
    return null;
  } catch (err) {
    if (checkAndHandleFirestoreError(err)) {
      console.info('Firestore read quota exceeded; using local class data.');
    } else {
      console.warn('Firestore getClassFromFirestore error:', err);
    }
    return null;
  }
}

/**
 * Fetch transactions (Plan A: Kept in LocalStorage only, 0 Firestore read quota)
 */
export async function getTransactionsFromFirestore(_classCode: string): Promise<Transaction[]> {
  // Plan A: Transactions are managed locally to prevent quota exhaustion
  return [];
}

/**
 * Delete single transaction / asset history document (Plan A: Local only)
 */
export async function deleteTransactionFromFirestore(_classCode: string, _txId: string): Promise<boolean> {
  return true;
}

/**
 * Delete multiple transactions / asset history documents (Plan A: Local only)
 */
export async function deleteMultipleTransactionsFromFirestore(_classCode: string, _txIds: string[]): Promise<boolean> {
  return true;
}

/**
 * Clear all transactions for a class (Plan A: Local only)
 */
export async function clearAllTransactionsFromFirestore(_classCode: string): Promise<boolean> {
  return true;
}

/**
 * Save student activity record / transaction
 * Plan A: Disabled to prevent quota exhaustion. All activity logs & ledger are maintained safely in LocalStorage.
 */
export async function logTransactionToFirestore(_classCode: string, _tx: Transaction): Promise<void> {
  // Plan A: Pure local storage persistence (0 Firestore writes)
  return;
}

/**
 * Subscribe to real-time class document updates
 */
export function subscribeToClass(
  classCode: string,
  onUpdate: (data: Partial<ClassEconomyState>) => void,
  onDocNotFound?: () => void
): Unsubscribe {
  if (!classCode || isFirestoreQuotaExceeded()) {
    return () => {};
  }
  const classDocRef = doc(db, 'classes', classCode);
  return onSnapshot(classDocRef, (snap) => {
    if (snap.exists()) {
      const data = snap.data();
      onUpdate({
        classCode: data.classCode || classCode,
        className: data.className,
        teacherName: data.teacherName,
        teacherEmail: data.teacherEmail,
        currencyUnit: data.currencyUnit,
        language: data.language,
        currentRound: data.currentRound,
        totalRounds: data.totalRounds,
        isTradingFrozen: data.isTradingFrozen,
        isLeaderboardPublic: data.isLeaderboardPublic !== undefined ? Boolean(data.isLeaderboardPublic) : true,
        depositInterestRate: data.depositInterestRate,
        newsMessage: data.newsMessage,
        newsArticles: (data.newsArticles as NewsArticle[]) || undefined,
        scheduledScenarios: Array.isArray(data.scheduledScenarios) ? (data.scheduledScenarios as ScheduledRoundScenario[]) : undefined,
        stocks: (data.stocks as StockInfo[]) || undefined,
        shopItems: (data.shopItems as ShopItem[]) || undefined,
      });
    } else {
      if (onDocNotFound) {
        onDocNotFound();
      }
    }
  }, (err) => {
    if (checkAndHandleFirestoreError(err)) {
      console.info('Firestore subscribeToClass paused: Daily quota reached.');
    } else {
      console.warn('Firestore subscribeToClass error:', err);
    }
  });
}

/**
 * Ultra-lightweight real-time listener for an individual student (1 document only).
 * When the teacher advances the round, pays interest, or awards fines/rewards, this student's device
 * updates in under 0.5 seconds with ZERO polling and only 1 document read per round!
 */
export function subscribeToSingleStudent(
  classCode: string,
  studentId: string,
  onUpdate: (student: Student) => void
): Unsubscribe {
  if (!classCode || !studentId || isFirestoreQuotaExceeded()) {
    return () => {};
  }
  try {
    const studentRef = doc(db, 'classes', classCode, 'students', studentId);
    return onSnapshot(
      studentRef,
      (docSnap) => {
        if (docSnap.exists()) {
          const student = sanitizeFirestoreStudent(docSnap.data(), docSnap.id);
          onUpdate(student);
        }
      },
      (err) => {
        if (checkAndHandleFirestoreError(err)) {
          console.info('Single student subscription paused due to quota.');
        } else {
          console.warn('subscribeToSingleStudent error:', err);
        }
      }
    );
  } catch (err) {
    console.warn('subscribeToSingleStudent setup error:', err);
    return () => {};
  }
}

/**
 * Real-time roster listener for the TEACHER dashboard.
 * Firestore only bills reads for documents that actually changed after the first snapshot, so this is
 * both faster (student trades appear within ~1s) and cheaper than re-fetching the whole roster on a timer.
 */
export function subscribeToStudents(
  classCode: string,
  onUpdate: (students: Student[]) => void,
  onError?: (err: any) => void
): Unsubscribe {
  if (!classCode || isFirestoreQuotaExceeded()) {
    return () => {};
  }
  try {
    const colRef = collection(db, 'classes', classCode, 'students');
    return onSnapshot(
      colRef,
      (snap) => {
        const list: Student[] = [];
        snap.forEach((d) => list.push(sanitizeFirestoreStudent(d.data(), d.id)));
        onUpdate(list);
      },
      (err) => {
        if (checkAndHandleFirestoreError(err)) {
          console.info('Student roster subscription paused due to quota.');
        } else {
          console.warn('subscribeToStudents error:', err);
        }
        onError?.(err);
      }
    );
  } catch (err) {
    console.warn('subscribeToStudents setup error:', err);
    return () => {};
  }
}

/**
 * Plan A: Real-time transactions streaming removed to save Firestore read quota.
 * Transactions are managed locally in client storage.
 */
export function subscribeToTransactions(
  _classCode: string,
  _onUpdate: (transactions: Transaction[]) => void
): Unsubscribe {
  // Plan A: Disabled to prevent background loop reads
  return () => {};
}

/**
 * Update a teacher profile document (never stores a password).
 * New-style accounts are keyed by their Firebase Auth uid; legacy docs by their old id.
 */
export async function saveTeacherToFirestore(teacher: TeacherAccount) {
  if (!teacher.uid && !teacher.email && !teacher.teacherId) return;
  try {
    const docId = teacher.uid || teacher.teacherId || teacher.email.replace(/[@.]/g, '_');
    const { password: _pw, ...rest } = teacher as any;
    await setDoc(doc(db, 'teachers', docId), cleanFirestoreData(rest), { merge: true });
  } catch (err) {
    console.warn('Firestore saveTeacher error:', err);
  }
}

/**
 * Get teacher account from Firestore by email or teacherId
 */
export async function getTeacherFromFirestore(identifier: string): Promise<TeacherAccount | null> {
  if (!identifier) return null;
  if (isFirestoreQuotaExceeded()) return null;
  try {
    const cleanId = identifier.trim();
    const docId = cleanId.replace(/[@.]/g, '_');
    const teacherRef = doc(db, 'teachers', docId);
    const snap = await getDoc(teacherRef);
    if (snap.exists()) {
      return snap.data() as TeacherAccount;
    }
    // Also try direct cleanId
    const directRef = doc(db, 'teachers', cleanId);
    const directSnap = await getDoc(directRef);
    if (directSnap.exists()) {
      return directSnap.data() as TeacherAccount;
    }

    // Query collection to find matching email or teacherId regardless of doc key
    const teachersCol = collection(db, 'teachers');
    const allSnaps = await getDocs(teachersCol);
    for (const d of allSnaps.docs) {
      const data = d.data() as TeacherAccount;
      if (
        (data.email && data.email.toLowerCase() === cleanId.toLowerCase()) ||
        (data.teacherId && data.teacherId.toLowerCase() === cleanId.toLowerCase())
      ) {
        return data;
      }
    }

    return null;
  } catch (err) {
    if (checkAndHandleFirestoreError(err)) {
      console.info('Firestore getTeacher paused: Daily quota reached.');
    } else {
      console.warn('Firestore getTeacher error:', err);
    }
    return null;
  }
}

// ============================================================================
// SERVER-AUTHORITATIVE ATOMIC TRANSACTIONS (PREVENT BALANCE INCONSISTENCY)
// ============================================================================

export interface AtomicStudentResult {
  ok: boolean;
  student?: Student;
  receiverStudent?: Student;
  actualAmount?: number;
  actualShares?: number;
  stockName?: string;
  error?: string;
  fallbackToLocal?: boolean;
}

class BusinessRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BusinessRuleError';
  }
}

function isQuotaOrNetworkFailure(err: any): boolean {
  if (!err || err instanceof BusinessRuleError) return false;
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  if (checkAndHandleFirestoreError(err)) return true;
  return (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'cancelled' ||
    code === 'failed-precondition' ||
    msg.includes('network') ||
    msg.includes('offline') ||
    msg.includes('fetch') ||
    msg.includes('quota')
  );
}

/**
 * Atomic Deposit: Reads live class freeze status and student balance in a Firestore transaction.
 */
export async function runAtomicDeposit(
  classCode: string,
  studentId: string,
  amount: number,
  fallbackStudent?: Student
): Promise<AtomicStudentResult> {
  const cleanAmt = toSafeInt(amount, 0);
  if (!classCode || !studentId || cleanAmt <= 0) {
    return { ok: false, error: '유효한 입금 금액을 입력해 주세요.' };
  }
  if (isFirestoreQuotaExceeded()) {
    return { ok: false, fallbackToLocal: true };
  }
  try {
    const classRef = doc(db, 'classes', classCode);
    const studentRef = doc(db, 'classes', classCode, 'students', studentId);

    const committed = await runTransaction(db, async (tx) => {
      const [classSnap, studentSnap] = await Promise.all([tx.get(classRef), tx.get(studentRef)]);
      if (classSnap.exists() && classSnap.data()?.isTradingFrozen) {
        throw new BusinessRuleError('현재 거래 정지 상태입니다.');
      }
      const current = studentSnap.exists()
        ? sanitizeFirestoreStudent(studentSnap.data(), studentId)
        : (fallbackStudent ? sanitizeFirestoreStudent(fallbackStudent, studentId) : null);

      if (!current) {
        throw new BusinessRuleError('학생 정보를 찾을 수 없습니다.');
      }
      const liveCash = toSafeInt(current.cash);
      const liveSavings = toSafeInt(current.savings);
      if (liveCash < cleanAmt) {
        throw new BusinessRuleError(`보유 현금(${liveCash.toLocaleString()}원)이 부족합니다.`);
      }

      const updated: Student = {
        ...current,
        cash: liveCash - cleanAmt,
        savings: liveSavings + cleanAmt,
        recentActivity: '저축 입금',
        balanceVersion: (current.balanceVersion || 0) + 1,
        updatedAtMs: Date.now()
      };
      const rawExisting = studentSnap.exists() ? (studentSnap.data() as Record<string, any>) : undefined;
      tx.set(studentRef, buildFullStudentDocForTx(rawExisting, updated));
      return updated;
    });

    return { ok: true, student: committed, actualAmount: cleanAmt };
  } catch (err: any) {
    if (err instanceof BusinessRuleError) {
      return { ok: false, error: err.message };
    }
    if (isQuotaOrNetworkFailure(err)) {
      return { ok: false, fallbackToLocal: true };
    }
    console.warn('runAtomicDeposit error:', err);
    return { ok: false, error: '입금 처리 중 일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/**
 * Atomic Withdraw: Reads live class freeze status and student savings in a Firestore transaction.
 */
export async function runAtomicWithdraw(
  classCode: string,
  studentId: string,
  amount: number,
  fallbackStudent?: Student
): Promise<AtomicStudentResult> {
  const cleanAmt = toSafeInt(amount, 0);
  if (!classCode || !studentId || cleanAmt <= 0) {
    return { ok: false, error: '유효한 출금 금액을 입력해 주세요.' };
  }
  if (isFirestoreQuotaExceeded()) {
    return { ok: false, fallbackToLocal: true };
  }
  try {
    const classRef = doc(db, 'classes', classCode);
    const studentRef = doc(db, 'classes', classCode, 'students', studentId);

    const committed = await runTransaction(db, async (tx) => {
      const [classSnap, studentSnap] = await Promise.all([tx.get(classRef), tx.get(studentRef)]);
      if (classSnap.exists() && classSnap.data()?.isTradingFrozen) {
        throw new BusinessRuleError('현재 거래 정지 상태입니다.');
      }
      const current = studentSnap.exists()
        ? sanitizeFirestoreStudent(studentSnap.data(), studentId)
        : (fallbackStudent ? sanitizeFirestoreStudent(fallbackStudent, studentId) : null);

      if (!current) {
        throw new BusinessRuleError('학생 정보를 찾을 수 없습니다.');
      }
      const liveCash = toSafeInt(current.cash);
      const liveSavings = toSafeInt(current.savings);
      if (liveSavings < cleanAmt) {
        throw new BusinessRuleError(`예금 잔액(${liveSavings.toLocaleString()}원)이 부족합니다.`);
      }

      const updated: Student = {
        ...current,
        cash: liveCash + cleanAmt,
        savings: liveSavings - cleanAmt,
        recentActivity: '저축 출금',
        balanceVersion: (current.balanceVersion || 0) + 1,
        updatedAtMs: Date.now()
      };
      const rawExisting = studentSnap.exists() ? (studentSnap.data() as Record<string, any>) : undefined;
      tx.set(studentRef, buildFullStudentDocForTx(rawExisting, updated));
      return updated;
    });

    return { ok: true, student: committed, actualAmount: cleanAmt };
  } catch (err: any) {
    if (err instanceof BusinessRuleError) {
      return { ok: false, error: err.message };
    }
    if (isQuotaOrNetworkFailure(err)) {
      return { ok: false, fallbackToLocal: true };
    }
    console.warn('runAtomicWithdraw error:', err);
    return { ok: false, error: '출금 처리 중 일시적인 오류가 발생했습니다.' };
  }
}

/**
 * Atomic Stock Buy: Uses LIVE Firestore stock prices & student cash inside the transaction.
 */
export async function runAtomicBuyStock(
  classCode: string,
  studentId: string,
  stockId: string,
  shares: number,
  customAmount?: number,
  fallbackStocks?: StockInfo[],
  fallbackStudent?: Student
): Promise<AtomicStudentResult> {
  if (!classCode || !studentId || !stockId) {
    return { ok: false, error: '주식 매수 정보가 올바르지 않습니다.' };
  }
  if (isFirestoreQuotaExceeded()) {
    return { ok: false, fallbackToLocal: true };
  }
  try {
    const classRef = doc(db, 'classes', classCode);
    const studentRef = doc(db, 'classes', classCode, 'students', studentId);

    const res = await runTransaction(db, async (tx) => {
      const [classSnap, studentSnap] = await Promise.all([tx.get(classRef), tx.get(studentRef)]);
      const classData = classSnap.exists() ? classSnap.data() : null;
      if (classData?.isTradingFrozen) {
        throw new BusinessRuleError('현재 거래 정지 상태입니다.');
      }

      const liveStocks: StockInfo[] =
        Array.isArray(classData?.stocks) && classData.stocks.length > 0
          ? classData.stocks
          : (fallbackStocks || []);
      const stock = liveStocks.find((s) => s.id === stockId);
      if (!stock || (stock.currentPrice || 0) <= 0) {
        throw new BusinessRuleError('해당 주식 종목 정보를 찾을 수 없습니다.');
      }

      const current = studentSnap.exists()
        ? sanitizeFirestoreStudent(studentSnap.data(), studentId)
        : (fallbackStudent ? sanitizeFirestoreStudent(fallbackStudent, studentId) : null);
      if (!current) {
        throw new BusinessRuleError('학생 정보를 찾을 수 없습니다.');
      }

      let totalCost: number;
      let effectiveShares: number;

      if (customAmount !== undefined && customAmount > 0) {
        totalCost = toSafeInt(customAmount, 0);
        if (totalCost <= 0) throw new BusinessRuleError('매수 금액은 1원 이상이어야 합니다.');
        effectiveShares = calcBuySharesFromAmount(totalCost, stock.currentPrice);
      } else {
        if (!Number.isFinite(shares) || shares <= 0) throw new BusinessRuleError('매수 수량은 0주보다 커야 합니다.');
        effectiveShares = toSafeShares(shares);
        totalCost = calcBuyCostFromShares(effectiveShares, stock.currentPrice);
      }
      if (totalCost <= 0 || effectiveShares <= 0) {
        throw new BusinessRuleError('매수 금액 또는 수량이 너무 작습니다.');
      }

      const liveCash = toSafeInt(current.cash);
      if (liveCash < totalCost) {
        throw new BusinessRuleError(`보유 현금(${liveCash.toLocaleString()}원)이 부족합니다.`);
      }

      const currentShares = toSafeShares((current.stockShares || {})[stockId] || 0);
      const newShares = toSafeShares(currentShares + effectiveShares);
      if (newShares <= currentShares) {
        throw new BusinessRuleError('매수 수량이 너무 작아 체결할 수 없습니다.');
      }
      const updatedSharesMap = sanitizeStockSharesMap({
        ...(current.stockShares || {}),
        [stockId]: newShares
      });

      const updated: Student = {
        ...current,
        cash: liveCash - totalCost,
        stockShares: updatedSharesMap,
        recentActivity: `${stock.name} 매수`,
        balanceVersion: (current.balanceVersion || 0) + 1,
        updatedAtMs: Date.now()
      };
      const rawExisting = studentSnap.exists() ? (studentSnap.data() as Record<string, any>) : undefined;
      tx.set(studentRef, buildFullStudentDocForTx(rawExisting, updated));
      return { updated, totalCost, effectiveShares, stockName: stock.name };
    });

    return {
      ok: true,
      student: res.updated,
      actualAmount: res.totalCost,
      actualShares: res.effectiveShares,
      stockName: res.stockName
    };
  } catch (err: any) {
    if (err instanceof BusinessRuleError) {
      return { ok: false, error: err.message };
    }
    if (isQuotaOrNetworkFailure(err)) {
      return { ok: false, fallbackToLocal: true };
    }
    console.warn('runAtomicBuyStock error:', err);
    return { ok: false, error: '주식 매수 처리 중 오류가 발생했습니다.' };
  }
}

/**
 * Atomic Stock Sell: Uses LIVE Firestore stock prices & student shares inside the transaction.
 */
export async function runAtomicSellStock(
  classCode: string,
  studentId: string,
  stockId: string,
  shares: number,
  customAmount?: number,
  fallbackStocks?: StockInfo[],
  fallbackStudent?: Student
): Promise<AtomicStudentResult> {
  if (!classCode || !studentId || !stockId) {
    return { ok: false, error: '주식 매도 정보가 올바르지 않습니다.' };
  }
  if (isFirestoreQuotaExceeded()) {
    return { ok: false, fallbackToLocal: true };
  }
  try {
    const classRef = doc(db, 'classes', classCode);
    const studentRef = doc(db, 'classes', classCode, 'students', studentId);

    const res = await runTransaction(db, async (tx) => {
      const [classSnap, studentSnap] = await Promise.all([tx.get(classRef), tx.get(studentRef)]);
      const classData = classSnap.exists() ? classSnap.data() : null;
      if (classData?.isTradingFrozen) {
        throw new BusinessRuleError('현재 거래 정지 상태입니다.');
      }

      const liveStocks: StockInfo[] =
        Array.isArray(classData?.stocks) && classData.stocks.length > 0
          ? classData.stocks
          : (fallbackStocks || []);
      const stock = liveStocks.find((s) => s.id === stockId);
      if (!stock || (stock.currentPrice || 0) <= 0) {
        throw new BusinessRuleError('해당 주식 종목 정보를 찾을 수 없습니다.');
      }

      const current = studentSnap.exists()
        ? sanitizeFirestoreStudent(studentSnap.data(), studentId)
        : (fallbackStudent ? sanitizeFirestoreStudent(fallbackStudent, studentId) : null);
      if (!current) {
        throw new BusinessRuleError('학생 정보를 찾을 수 없습니다.');
      }

      const currentShares = toSafeShares((current.stockShares || {})[stockId] || 0);
      if (currentShares <= 0) {
        throw new BusinessRuleError(`보유 중인 ${stock.name} 주식이 없습니다.`);
      }

      let totalReturn: number;
      let effectiveShares: number;

      if (customAmount !== undefined && customAmount > 0) {
        const requestedReturn = toSafeInt(customAmount, 0);
        if (requestedReturn <= 0) {
          throw new BusinessRuleError('매도 금액은 1원 이상이어야 합니다.');
        }
        const maxPossibleReturn = calcSellReturnFromShares(currentShares, stock.currentPrice);
        if (maxPossibleReturn <= 0) {
          throw new BusinessRuleError('매도 가능한 주식 평가액이 1원 미만입니다.');
        }
        if (requestedReturn >= maxPossibleReturn) {
          totalReturn = maxPossibleReturn;
          effectiveShares = currentShares;
        } else {
          totalReturn = requestedReturn;
          effectiveShares = Math.min(currentShares, calcSellSharesFromAmount(totalReturn, stock.currentPrice));
        }
      } else {
        if (!Number.isFinite(shares) || shares <= 0) {
          throw new BusinessRuleError('매도 수량은 0주보다 커야 합니다.');
        }
        effectiveShares = Math.min(currentShares, toSafeShares(shares));
        totalReturn = calcSellReturnFromShares(effectiveShares, stock.currentPrice);
      }

      if (totalReturn <= 0 || effectiveShares <= 0) {
        throw new BusinessRuleError('매도 금액 또는 수량이 너무 작습니다.');
      }

      const remainingShares = toSafeShares(currentShares - effectiveShares);
      if (remainingShares >= currentShares) {
        throw new BusinessRuleError('매도 수량이 정상적으로 차감되지 않아 거래가 취소되었습니다.');
      }

      const updatedSharesMap = sanitizeStockSharesMap({
        ...(current.stockShares || {}),
        [stockId]: remainingShares
      });
      const verifiedNextShares = toSafeShares(updatedSharesMap[stockId] || 0);
      if (verifiedNextShares >= currentShares) {
        throw new BusinessRuleError('매도 수량이 정상적으로 차감되지 않아 거래가 취소되었습니다.');
      }

      const updated: Student = {
        ...current,
        cash: toSafeInt(current.cash) + totalReturn,
        stockShares: updatedSharesMap,
        recentActivity: `${stock.name} 매도`,
        balanceVersion: (current.balanceVersion || 0) + 1,
        updatedAtMs: Date.now()
      };
      const rawExisting = studentSnap.exists() ? (studentSnap.data() as Record<string, any>) : undefined;
      tx.set(studentRef, buildFullStudentDocForTx(rawExisting, updated));
      return { updated, totalReturn, effectiveShares, stockName: stock.name };
    });

    return {
      ok: true,
      student: res.updated,
      actualAmount: res.totalReturn,
      actualShares: res.effectiveShares,
      stockName: res.stockName
    };
  } catch (err: any) {
    if (err instanceof BusinessRuleError) {
      return { ok: false, error: err.message };
    }
    if (isQuotaOrNetworkFailure(err)) {
      return { ok: false, fallbackToLocal: true };
    }
    console.warn('runAtomicSellStock error:', err);
    return { ok: false, error: '주식 매도 처리 중 오류가 발생했습니다.' };
  }
}

/**
 * Atomic Shop Purchase: Checks live cash >= item.price and appends coupon atomically.
 */
export async function runAtomicBuyShopItem(
  classCode: string,
  studentId: string,
  item: ShopItem,
  newCoupon: Coupon,
  fallbackStudent?: Student
): Promise<AtomicStudentResult> {
  const itemPrice = toSafeInt(item.price, 0);
  if (!classCode || !studentId || itemPrice < 0) {
    return { ok: false, error: '상점 결제 정보가 올바르지 않습니다.' };
  }
  if (isFirestoreQuotaExceeded()) {
    return { ok: false, fallbackToLocal: true };
  }
  try {
    const studentRef = doc(db, 'classes', classCode, 'students', studentId);

    const committed = await runTransaction(db, async (tx) => {
      const studentSnap = await tx.get(studentRef);
      const current = studentSnap.exists()
        ? sanitizeFirestoreStudent(studentSnap.data(), studentId)
        : (fallbackStudent ? sanitizeFirestoreStudent(fallbackStudent, studentId) : null);
      if (!current) {
        throw new BusinessRuleError('학생 정보를 찾을 수 없습니다.');
      }

      const liveCash = toSafeInt(current.cash);
      if (liveCash < itemPrice) {
        throw new BusinessRuleError(`보유 현금(${liveCash.toLocaleString()}원)이 부족합니다.`);
      }

      const updated: Student = {
        ...current,
        cash: liveCash - itemPrice,
        recentActivity: `${item.name} 결제`,
        couponsOwned: [newCoupon, ...(current.couponsOwned || [])],
        balanceVersion: (current.balanceVersion || 0) + 1,
        updatedAtMs: Date.now()
      };
      const rawExisting = studentSnap.exists() ? (studentSnap.data() as Record<string, any>) : undefined;
      tx.set(studentRef, buildFullStudentDocForTx(rawExisting, updated));
      return updated;
    });

    return { ok: true, student: committed, actualAmount: itemPrice };
  } catch (err: any) {
    if (err instanceof BusinessRuleError) {
      return { ok: false, error: err.message };
    }
    if (isQuotaOrNetworkFailure(err)) {
      return { ok: false, fallbackToLocal: true };
    }
    console.warn('runAtomicBuyShopItem error:', err);
    return { ok: false, error: '상점 결제 처리 중 오류가 발생했습니다.' };
  }
}

/**
 * Atomic Money Transfer: Reads BOTH sender AND receiver from Firestore in the SAME transaction,
 * so the receiver's live balance is NEVER overwritten by stale sender cache!
 */
export async function runAtomicTransferMoney(
  classCode: string,
  senderId: string,
  receiverId: string | null,
  amount: number,
  senderActivity: string,
  receiverActivity: string,
  fallbackSender?: Student,
  fallbackReceiver?: Student | null
): Promise<AtomicStudentResult> {
  const cleanAmt = toSafeInt(amount, 0);
  if (!classCode || !senderId || cleanAmt <= 0) {
    return { ok: false, error: '1원 이상의 송금 금액을 입력해 주세요.' };
  }
  if (receiverId && receiverId === senderId) {
    return { ok: false, error: '본인에게는 송금할 수 없습니다.' };
  }
  if (isFirestoreQuotaExceeded()) {
    return { ok: false, fallbackToLocal: true };
  }
  try {
    const senderRef = doc(db, 'classes', classCode, 'students', senderId);
    const receiverRef = receiverId ? doc(db, 'classes', classCode, 'students', receiverId) : null;

    const result = await runTransaction(db, async (tx) => {
      const senderSnap = await tx.get(senderRef);
      const receiverSnap = receiverRef ? await tx.get(receiverRef) : null;

      const sender = senderSnap.exists()
        ? sanitizeFirestoreStudent(senderSnap.data(), senderId)
        : (fallbackSender ? sanitizeFirestoreStudent(fallbackSender, senderId) : null);

      if (!sender) {
        throw new BusinessRuleError('송금 학생 정보를 찾을 수 없습니다.');
      }
      const liveSenderCash = toSafeInt(sender.cash);
      if (liveSenderCash < cleanAmt) {
        throw new BusinessRuleError(`보유 현금(${liveSenderCash.toLocaleString()}원)이 부족합니다.`);
      }

      const nowMs = Date.now();
      const updatedSender: Student = {
        ...sender,
        cash: liveSenderCash - cleanAmt,
        recentActivity: senderActivity,
        balanceVersion: (sender.balanceVersion || 0) + 1,
        updatedAtMs: nowMs
      };

      let updatedReceiver: Student | undefined;
      if (receiverRef && receiverId) {
        const receiver = receiverSnap && receiverSnap.exists()
          ? sanitizeFirestoreStudent(receiverSnap.data(), receiverId)
          : (fallbackReceiver ? sanitizeFirestoreStudent(fallbackReceiver, receiverId) : null);

        if (receiver) {
          updatedReceiver = {
            ...receiver,
            cash: toSafeInt(receiver.cash) + cleanAmt,
            recentActivity: receiverActivity,
            balanceVersion: (receiver.balanceVersion || 0) + 1,
            updatedAtMs: nowMs
          };
          const rawReceiverExisting = receiverSnap && receiverSnap.exists() ? (receiverSnap.data() as Record<string, any>) : undefined;
          tx.set(receiverRef, buildFullStudentDocForTx(rawReceiverExisting, updatedReceiver));
        }
      }

      const rawSenderExisting = senderSnap.exists() ? (senderSnap.data() as Record<string, any>) : undefined;
      tx.set(senderRef, buildFullStudentDocForTx(rawSenderExisting, updatedSender));
      return { updatedSender, updatedReceiver };
    });

    return {
      ok: true,
      student: result.updatedSender,
      receiverStudent: result.updatedReceiver,
      actualAmount: cleanAmt
    };
  } catch (err: any) {
    if (err instanceof BusinessRuleError) {
      return { ok: false, error: err.message };
    }
    if (isQuotaOrNetworkFailure(err)) {
      return { ok: false, fallbackToLocal: true };
    }
    console.warn('runAtomicTransferMoney error:', err);
    return { ok: false, error: '송금 처리 중 오류가 발생했습니다.' };
  }
}

/**
 * Atomic Portfolio Rebalance: Computes cash/savings/shares against LIVE stock prices & student assets.
 */
export async function runAtomicRebalance(
  classCode: string,
  studentId: string,
  targetCashPct: number,
  targetSavingsPct: number,
  targetStockPct: number,
  fallbackStocks?: StockInfo[],
  fallbackStudent?: Student
): Promise<AtomicStudentResult> {
  if (!classCode || !studentId) {
    return { ok: false, error: '리밸런싱 정보가 올바르지 않습니다.' };
  }
  const pctsValid =
    Number.isFinite(targetCashPct) &&
    Number.isFinite(targetSavingsPct) &&
    Number.isFinite(targetStockPct) &&
    targetCashPct >= 0 &&
    targetSavingsPct >= 0 &&
    targetStockPct >= 0 &&
    targetCashPct <= 100 &&
    targetSavingsPct <= 100 &&
    targetStockPct <= 100 &&
    Math.abs(targetCashPct + targetSavingsPct + targetStockPct - 100) <= 0.01;
  if (!pctsValid) {
    return { ok: false, error: '목표 자산 비중의 합은 100%여야 합니다.' };
  }
  if (isFirestoreQuotaExceeded()) {
    return { ok: false, fallbackToLocal: true };
  }
  try {
    const classRef = doc(db, 'classes', classCode);
    const studentRef = doc(db, 'classes', classCode, 'students', studentId);

    const committed = await runTransaction(db, async (tx) => {
      const [classSnap, studentSnap] = await Promise.all([tx.get(classRef), tx.get(studentRef)]);
      const classData = classSnap.exists() ? classSnap.data() : null;
      if (classData?.isTradingFrozen) {
        throw new BusinessRuleError('현재 거래 정지 상태입니다.');
      }

      const stocksList: StockInfo[] =
        Array.isArray(classData?.stocks) && classData.stocks.length > 0
          ? classData.stocks
          : (fallbackStocks || []);

      const current = studentSnap.exists()
        ? sanitizeFirestoreStudent(studentSnap.data(), studentId)
        : (fallbackStudent ? sanitizeFirestoreStudent(fallbackStudent, studentId) : null);
      if (!current) {
        throw new BusinessRuleError('학생 정보를 찾을 수 없습니다.');
      }

      const currentSharesMap = current.stockShares || {};
      const currentTotalStock = toSafeInt(
        stocksList.reduce((sum, st) => sum + toSafeShares(currentSharesMap[st.id] || 0) * (st.currentPrice || 0), 0)
      );
      const totalAssets = toSafeInt(current.cash) + toSafeInt(current.savings) + currentTotalStock;
      if (totalAssets <= 0) {
        throw new BusinessRuleError('리밸런싱할 보유 자산이 없습니다.');
      }

      const targetSavingsAmt = toSafeInt(totalAssets * (targetSavingsPct / 100));
      const targetStockVal = toSafeInt(totalAssets * (targetStockPct / 100));
      const newShares: Record<string, number> = {};

      if (targetStockVal > 0 && stocksList.length > 0) {
        if (currentTotalStock > 0) {
          stocksList.forEach(st => {
            const currentVal = toSafeShares(currentSharesMap[st.id] || 0) * (st.currentPrice || 0);
            const ratio = currentVal / currentTotalStock;
            const targetValForStock = targetStockVal * ratio;
            newShares[st.id] = calcBuySharesFromAmount(Math.floor(targetValForStock), st.currentPrice || 0);
          });
        } else {
          const perStockVal = targetStockVal / stocksList.length;
          stocksList.forEach(st => {
            newShares[st.id] = calcBuySharesFromAmount(Math.floor(perStockVal), st.currentPrice || 0);
          });
        }
      }

      const cleanedShares = sanitizeStockSharesMap(newShares);
      // Floor so the stock value credited never exceeds what was actually converted (1원 precision)
      const actualStockVal = Math.floor(
        stocksList.reduce((sum, st) => sum + (cleanedShares[st.id] || 0) * (st.currentPrice || 0), 0) + 1e-6
      );
      const actualSavingsAmt = Math.min(Math.max(0, totalAssets - actualStockVal), targetSavingsAmt);
      const actualCashAmt = Math.max(0, totalAssets - actualStockVal - actualSavingsAmt);

      const updated: Student = {
        ...current,
        cash: toSafeInt(actualCashAmt),
        savings: toSafeInt(actualSavingsAmt),
        stockShares: cleanedShares,
        recentActivity: `자산 비중 리밸런싱 (${targetCashPct}% / ${targetSavingsPct}% / ${targetStockPct}%)`,
        balanceVersion: (current.balanceVersion || 0) + 1,
        updatedAtMs: Date.now()
      };
      const rawExisting = studentSnap.exists() ? (studentSnap.data() as Record<string, any>) : undefined;
      tx.set(studentRef, buildFullStudentDocForTx(rawExisting, updated));
      return updated;
    });

    return { ok: true, student: committed };
  } catch (err: any) {
    if (err instanceof BusinessRuleError) {
      return { ok: false, error: err.message };
    }
    if (isQuotaOrNetworkFailure(err)) {
      return { ok: false, fallbackToLocal: true };
    }
    console.warn('runAtomicRebalance error:', err);
    return { ok: false, error: '리밸런싱 처리 중 오류가 발생했습니다.' };
  }
}

/**
 * Atomic Debt Repayment: Reads live cash & debt before deducting.
 */
export async function runAtomicRepayDebt(
  classCode: string,
  studentId: string,
  amount: number,
  fallbackStudent?: Student
): Promise<AtomicStudentResult> {
  const reqAmt = toSafeInt(amount, 0);
  if (!classCode || !studentId || reqAmt <= 0) {
    return { ok: false, error: '상환 금액은 1원 이상이어야 합니다.' };
  }
  if (isFirestoreQuotaExceeded()) {
    return { ok: false, fallbackToLocal: true };
  }
  try {
    const classRef = doc(db, 'classes', classCode);
    const studentRef = doc(db, 'classes', classCode, 'students', studentId);

    const res = await runTransaction(db, async (tx) => {
      const [classSnap, studentSnap] = await Promise.all([tx.get(classRef), tx.get(studentRef)]);
      if (classSnap.exists() && classSnap.data()?.isTradingFrozen) {
        throw new BusinessRuleError('현재 거래 정지 상태입니다.');
      }
      const current = studentSnap.exists()
        ? sanitizeFirestoreStudent(studentSnap.data(), studentId)
        : (fallbackStudent ? sanitizeFirestoreStudent(fallbackStudent, studentId) : null);
      if (!current) {
        throw new BusinessRuleError('학생 정보를 찾을 수 없습니다.');
      }

      const liveCash = toSafeInt(current.cash);
      const liveDebt = toSafeInt(current.debt);
      if (liveDebt <= 0) throw new BusinessRuleError('상환할 학급 부채(빚)가 없습니다.');
      if (liveCash <= 0) throw new BusinessRuleError('보유 현금이 부족합니다.');

      const cleanAmt = Math.min(liveCash, Math.min(liveDebt, reqAmt));
      if (cleanAmt <= 0) throw new BusinessRuleError('유효한 상환 금액이 아닙니다.');

      const updated: Student = {
        ...current,
        cash: liveCash - cleanAmt,
        debt: liveDebt - cleanAmt,
        recentActivity: `부채 상환 (-${cleanAmt.toLocaleString()}원)`,
        balanceVersion: (current.balanceVersion || 0) + 1,
        updatedAtMs: Date.now()
      };
      const rawExisting = studentSnap.exists() ? (studentSnap.data() as Record<string, any>) : undefined;
      tx.set(studentRef, buildFullStudentDocForTx(rawExisting, updated));
      return { updated, cleanAmt };
    });

    return { ok: true, student: res.updated, actualAmount: res.cleanAmt };
  } catch (err: any) {
    if (err instanceof BusinessRuleError) {
      return { ok: false, error: err.message };
    }
    if (isQuotaOrNetworkFailure(err)) {
      return { ok: false, fallbackToLocal: true };
    }
    console.warn('runAtomicRepayDebt error:', err);
    return { ok: false, error: '부채 상환 중 오류가 발생했습니다.' };
  }
}

/**
 * Atomic Forgive Student Debt (Teacher): Reads live student debt before reducing.
 */
export async function runAtomicForgiveStudentDebt(
  classCode: string,
  studentId: string,
  amount?: number,
  fallbackStudent?: Student
): Promise<AtomicStudentResult> {
  if (!classCode || !studentId) {
    return { ok: false, error: '학생 정보가 올바르지 않습니다.' };
  }
  if (isFirestoreQuotaExceeded()) {
    return { ok: false, fallbackToLocal: true };
  }
  try {
    const studentRef = doc(db, 'classes', classCode, 'students', studentId);
    const res = await runTransaction(db, async (tx) => {
      const snap = await tx.get(studentRef);
      const current = snap.exists()
        ? sanitizeFirestoreStudent(snap.data(), studentId)
        : (fallbackStudent ? sanitizeFirestoreStudent(fallbackStudent, studentId) : null);
      if (!current) throw new BusinessRuleError('학생 정보를 찾을 수 없습니다.');

      const liveDebt = toSafeInt(current.debt);
      if (liveDebt <= 0) throw new BusinessRuleError('해당 학생에게 남은 부채가 없습니다.');

      const cleanAmt = amount !== undefined && amount > 0 ? Math.min(liveDebt, toSafeInt(amount)) : liveDebt;
      if (cleanAmt <= 0) throw new BusinessRuleError('탕감할 부채 금액이 올바르지 않습니다.');

      const updated: Student = {
        ...current,
        debt: liveDebt - cleanAmt,
        recentActivity: `부채 ${cleanAmt.toLocaleString()}원 탕감`,
        balanceVersion: (current.balanceVersion || 0) + 1,
        updatedAtMs: Date.now()
      };
      const rawExisting = snap.exists() ? (snap.data() as Record<string, any>) : undefined;
      tx.set(studentRef, buildFullStudentDocForTx(rawExisting, updated));
      return { updated, cleanAmt };
    });

    return { ok: true, student: res.updated, actualAmount: res.cleanAmt };
  } catch (err: any) {
    if (err instanceof BusinessRuleError) {
      return { ok: false, error: err.message };
    }
    if (isQuotaOrNetworkFailure(err)) {
      return { ok: false, fallbackToLocal: true };
    }
    console.warn('runAtomicForgiveStudentDebt error:', err);
    return { ok: false, error: '부채 탕감 중 오류가 발생했습니다.' };
  }
}

/**
 * Atomic Teacher Round Settlement (per-student Firestore transactions).
 *
 * - Every student is settled inside its OWN runTransaction against the LIVE document, so trades a
 *   student makes while the teacher is settling are never overwritten (no read-then-blind-write).
 * - A `pendingSettlement` marker on the class doc + `lastSettlementId` on each student make the
 *   operation idempotent: if the network drops halfway, running settlement again finishes the
 *   remaining students without paying interest twice.
 */
export interface AtomicSettlementResult {
  ok: boolean;
  nextRound?: number;
  settledRound?: number;
  depositRate?: number;
  newsMessage?: string;
  stocks?: StockInfo[];
  students?: Student[];
  transactions?: Transaction[];
  scheduledScenarios?: ScheduledRoundScenario[];
  previousClassSnapshot?: Partial<ClassEconomyState>;
  previousStudents?: Student[];
  settlementId?: string;
  interestByStudent?: Record<string, number>;
  failedStudentIds?: string[];
  fallbackToLocal?: boolean;
  error?: string;
}

const PENDING_SETTLEMENT_RESUME_MS = 30 * 60 * 1000;

export async function runAtomicTeacherSettlement(
  classCode: string,
  options: {
    depositRate?: number;
    stockPrices?: Record<string, number>;
    newsMessage?: string;
    targetRoundOverride?: number;
    markScenarioIdExecuted?: string;
    executeSettlement?: boolean; // default true
  },
  fallbackState: ClassEconomyState
): Promise<AtomicSettlementResult> {
  if (!classCode) return { ok: false, error: '학급 코드가 없습니다.' };
  if (isFirestoreQuotaExceeded()) {
    return { ok: false, fallbackToLocal: true };
  }

  try {
    const classRef = doc(db, 'classes', classCode);

    // 1. Claim (or resume) a settlement id on the class document
    const claim = await runTransaction(db, async (tx) => {
      const snap = await tx.get(classRef);
      const data = snap.exists() ? (snap.data() as any) : {};
      const currentRound = Number(data?.currentRound ?? fallbackState.currentRound) || 1;
      const pending = data?.pendingSettlement;
      const nowMs = Date.now();
      if (
        pending &&
        typeof pending.id === 'string' &&
        pending.prevRound === currentRound &&
        nowMs - Number(pending.startedAtMs || 0) < PENDING_SETTLEMENT_RESUME_MS
      ) {
        return { id: pending.id as string, data, resumed: true };
      }
      const id = `settle-${currentRound}-${nowMs}-${Math.random().toString(36).slice(2, 7)}`;
      tx.set(classRef, { pendingSettlement: { id, prevRound: currentRound, startedAtMs: nowMs } }, { merge: true });
      return { id, data, resumed: false };
    });

    const liveClass = claim.data as Partial<ClassEconomyState>;
    const settlementId = claim.id;

    const prevRound = Number(liveClass?.currentRound ?? fallbackState.currentRound) || 1;
    const totalRounds = Number(liveClass?.totalRounds ?? fallbackState.totalRounds) || 10;
    const prevDepositRate = Number(liveClass?.depositInterestRate ?? fallbackState.depositInterestRate) || 0;
    const prevNewsMessage = liveClass?.newsMessage ?? fallbackState.newsMessage;
    const prevStocks: StockInfo[] = (Array.isArray(liveClass?.stocks) && liveClass!.stocks!.length > 0) ? liveClass!.stocks! : fallbackState.stocks;
    const prevScenarios: ScheduledRoundScenario[] = Array.isArray(liveClass?.scheduledScenarios)
      ? liveClass!.scheduledScenarios!
      : (fallbackState.scheduledScenarios || []);
    const currencyUnit = liveClass?.currencyUnit ?? fallbackState.currencyUnit ?? '원';

    const nextRound = options.targetRoundOverride !== undefined
      ? Math.min(totalRounds, Math.max(1, options.targetRoundOverride))
      : Math.min(totalRounds, prevRound + 1);
    const effectiveDepositRate = options.depositRate !== undefined && Number.isFinite(options.depositRate)
      ? options.depositRate
      : prevDepositRate;

    let updatedStocks = prevStocks;
    if (options.stockPrices && Object.keys(options.stockPrices).length > 0) {
      updatedStocks = prevStocks.map(st => {
        const newPrice = options.stockPrices![st.id];
        if (newPrice !== undefined && !isNaN(newPrice) && newPrice > 0) {
          const cleanPrice = Math.max(1, toSafeInt(newPrice, st.currentPrice));
          const prevPrice = toSafeInt(st.currentPrice, cleanPrice);
          const changeRate = prevPrice > 0 ? parseFloat((((cleanPrice - prevPrice) / prevPrice) * 100).toFixed(1)) : 0;
          return { ...st, previousPrice: prevPrice, currentPrice: cleanPrice, changeRate };
        }
        return st;
      });
    }

    const effectiveNews = options.newsMessage && options.newsMessage.trim()
      ? (options.newsMessage.trim().startsWith('📢') || options.newsMessage.trim().startsWith('🚨')
          ? options.newsMessage.trim()
          : `📢 ${options.newsMessage.trim()}`)
      : prevNewsMessage;

    const shouldSettle = options.executeSettlement !== false;
    const nowIso = new Date().toISOString();
    const nowFormatted = nowIso.replace('T', ' ').substring(0, 16);
    const nowTime = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });

    // 2. Determine the live roster (errors propagate so we never settle against a stale cache)
    const rosterSnap = await getDocs(collection(db, 'classes', classCode, 'students'));
    const rosterList: Student[] = [];
    rosterSnap.forEach(d => rosterList.push(sanitizeFirestoreStudent(d.data(), d.id)));
    const baseStudents = deduplicateStudents(rosterList).unique;

    const newTransactions: Transaction[] = [];
    const updatedStudents: Student[] = [];
    const previousStudents: Student[] = [];
    const interestByStudent: Record<string, number> = {};
    const failedStudentIds: string[] = [];

    const settleOne = async (studentId: string) => {
      const studentRef = doc(db, 'classes', classCode, 'students', studentId);
      return runTransaction(db, async (tx) => {
        const snap = await tx.get(studentRef);
        if (!snap.exists()) return null;
        const raw = snap.data() as Record<string, any>;
        const student = sanitizeFirestoreStudent(raw, studentId);
        if (raw.lastSettlementId === settlementId) {
          // Already settled by an earlier (interrupted) attempt of this same settlement
          return { before: student, after: student, earnedInterest: Number(raw.lastSettlementInterest) || 0, skipped: true };
        }

        const liveCash = toSafeInt(student.cash);
        const liveSavings = toSafeInt(student.savings);
        const liveDebt = toSafeInt(student.debt);
        const liveShares = sanitizeStockSharesMap(student.stockShares);

        const earnedInterest = shouldSettle ? toSafeInt(liveSavings * (effectiveDepositRate / 100)) : 0;
        const newSavings = liveSavings + earnedInterest;
        const stockVal = toSafeInt(
          updatedStocks.reduce((sum, st) => sum + (liveShares[st.id] || 0) * (st.currentPrice || 0), 0)
        );
        const totalAssets = Math.round(liveCash + newSavings + stockVal - liveDebt);

        const prevSnapshots = Array.isArray(student.roundHistory) ? [...student.roundHistory] : [];
        const prevSnap = prevSnapshots.find(s => s.round === prevRound - 1);
        const prevTotal = prevSnap ? prevSnap.totalAssets : (liveCash + liveSavings);
        const changeAmount = totalAssets - prevTotal;
        const changeRate = prevTotal > 0 ? parseFloat(((changeAmount / prevTotal) * 100).toFixed(1)) : 0;

        const newSnapshot: StudentRoundSnapshot = {
          round: prevRound,
          cash: liveCash,
          savings: newSavings,
          stockValue: stockVal,
          debt: liveDebt,
          totalAssets,
          changeAmount,
          changeRate,
          timestamp: nowFormatted,
          notes: shouldSettle
            ? (earnedInterest > 0 ? `이자 +${earnedInterest.toLocaleString()}${currencyUnit} 지급` : '정산 완료')
            : `Round ${nextRound} 예약 시나리오 전환`
        };

        const updated: Student = {
          ...student,
          cash: liveCash,
          savings: newSavings,
          debt: liveDebt,
          stockShares: liveShares,
          roundHistory: [...prevSnapshots.filter(s => s.round !== prevRound), newSnapshot].sort((a, b) => a.round - b.round),
          recentActivity: earnedInterest > 0
            ? `Round ${prevRound} 예금 이자 +${earnedInterest.toLocaleString()}${currencyUnit}`
            : `Round ${nextRound} 시작 (자산 변동 갱신)`,
          balanceVersion: (student.balanceVersion || 0) + 1,
          updatedAtMs: Date.now()
        };
        const fullDoc = buildFullStudentDocForTx(raw, updated);
        fullDoc.lastSettlementId = settlementId;
        fullDoc.lastSettlementInterest = earnedInterest;
        tx.set(studentRef, fullDoc);
        return { before: student, after: updated, earnedInterest, skipped: false };
      });
    };

    const chunkSize = 10;
    for (let i = 0; i < baseStudents.length; i += chunkSize) {
      const chunk = baseStudents.slice(i, i + chunkSize);
      const results = await Promise.allSettled(chunk.map(s => settleOne(s.id)));
      results.forEach((r, idx) => {
        const sid = chunk[idx].id;
        if (r.status === 'rejected') {
          failedStudentIds.push(sid);
          console.warn('Settlement failed for student', sid, r.reason);
          return;
        }
        if (!r.value) return;
        const { before, after, earnedInterest, skipped } = r.value;
        updatedStudents.push(after);
        previousStudents.push(before);
        interestByStudent[after.id] = earnedInterest;
        if (earnedInterest > 0 && !skipped) {
          newTransactions.push({
            id: `tx-interest-${Date.now()}-${after.id}`,
            studentId: after.id,
            studentName: after.name,
            type: 'deposit',
            amount: earnedInterest,
            round: prevRound,
            description: `Round ${prevRound} 예금 이자 지급 (+${effectiveDepositRate.toFixed(1)}%)`,
            timestamp: nowTime
          });
        }
      });
    }

    if (failedStudentIds.length > 0) {
      // Leave the round unchanged + pendingSettlement in place so a retry resumes safely.
      return {
        ok: false,
        failedStudentIds,
        error: `${failedStudentIds.length}명의 학생 정산이 네트워크 문제로 완료되지 않았습니다. 라운드는 아직 넘어가지 않았으니 다시 한 번 정산 버튼을 눌러 주세요. (이미 정산된 학생에게 이자가 두 번 지급되지 않습니다)`
      };
    }

    const updatedScenarios = options.markScenarioIdExecuted
      ? prevScenarios.map(sc =>
          sc.id === options.markScenarioIdExecuted
            ? { ...sc, status: 'executed' as const, executedAt: nowIso, updatedAt: nowIso }
            : sc
        )
      : prevScenarios;

    // 3. Advance the class document & release the pending marker
    await setDoc(
      classRef,
      {
        ...cleanFirestoreData({
          currentRound: nextRound,
          depositInterestRate: effectiveDepositRate,
          newsMessage: effectiveNews,
          stocks: updatedStocks,
          scheduledScenarios: updatedScenarios,
          lastSettlement: {
            id: settlementId,
            prevRound,
            nextRound,
            prevDepositRate,
            prevNewsMessage: prevNewsMessage || '',
            prevStocks,
            prevScenarios,
            settledAtMs: Date.now()
          },
          updatedAt: nowIso
        }),
        pendingSettlement: deleteField()
      },
      { merge: true }
    );

    updatedStudents.sort((a, b) => (a.number || 0) - (b.number || 0));

    return {
      ok: true,
      nextRound,
      settledRound: prevRound,
      depositRate: effectiveDepositRate,
      newsMessage: effectiveNews,
      stocks: updatedStocks,
      students: updatedStudents,
      transactions: newTransactions,
      scheduledScenarios: updatedScenarios,
      previousClassSnapshot: {
        currentRound: prevRound,
        depositInterestRate: prevDepositRate,
        newsMessage: prevNewsMessage,
        stocks: prevStocks,
        scheduledScenarios: prevScenarios
      },
      previousStudents,
      settlementId,
      interestByStudent
    };
  } catch (err: any) {
    if (isQuotaOrNetworkFailure(err)) {
      return {
        ok: false,
        error: '인터넷 연결이 불안정하여 정산을 완료하지 못했습니다. 연결을 확인한 뒤 다시 시도해 주세요. (다시 시도해도 이자가 중복 지급되지 않습니다)'
      };
    }
    console.warn('runAtomicTeacherSettlement error:', err);
    return { ok: false, error: '라운드 정산 중 오류가 발생했습니다.' };
  }
}

/**
 * Undo the most recent settlement: per-student transactions subtract ONLY the interest that settlement
 * paid (any trades made afterwards are preserved), restore the previous round snapshot, then roll the
 * class document back to the pre-settlement round / rate / prices.
 */
export async function runAtomicUndoSettlement(
  classCode: string,
  settlementId: string,
  previousStudents: Student[]
): Promise<{ ok: boolean; students?: Student[]; classFields?: Partial<ClassEconomyState>; error?: string }> {
  if (!classCode) return { ok: false, error: '되돌릴 정산 정보가 없습니다.' };
  try {
    const classRef = doc(db, 'classes', classCode);
    const classSnap = await getDoc(classRef);
    const last = classSnap.exists() ? (classSnap.data() as any)?.lastSettlement : null;
    if (!last || (settlementId && last.id !== settlementId)) {
      return { ok: false, error: '되돌릴 수 있는 최근 정산 기록이 없거나, 이미 다른 정산이 진행되었습니다.' };
    }
    // Empty id = "undo the latest settlement" (e.g. after a page reload lost the in-memory id)
    settlementId = last.id;

    const prevMap = new Map(previousStudents.map(s => [s.id, s]));
    const rosterSnap = await getDocs(collection(db, 'classes', classCode, 'students'));
    const ids: string[] = [];
    rosterSnap.forEach(d => ids.push(d.id));

    const restored: Student[] = [];
    const chunkSize = 10;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const results = await Promise.all(chunk.map(id => {
        const ref = doc(db, 'classes', classCode, 'students', id);
        return runTransaction(db, async (tx) => {
          const snap = await tx.get(ref);
          if (!snap.exists()) return null;
          const raw = snap.data() as Record<string, any>;
          const cur = sanitizeFirestoreStudent(raw, id);
          if (raw.lastSettlementId !== settlementId) return cur;
          const interest = toSafeInt(raw.lastSettlementInterest, 0);
          const prev = prevMap.get(id);
          const prevSnapForRound = prev?.roundHistory?.find(s => s.round === last.prevRound);
          const history = (cur.roundHistory || []).filter(s => s.round !== last.prevRound);
          if (prevSnapForRound) history.push(prevSnapForRound);
          history.sort((a, b) => a.round - b.round);
          const updated: Student = {
            ...cur,
            savings: Math.max(0, toSafeInt(cur.savings) - interest),
            roundHistory: history,
            recentActivity: '라운드 정산 취소 (이자 회수)',
            balanceVersion: (cur.balanceVersion || 0) + 1,
            updatedAtMs: Date.now()
          };
          const fullDoc = buildFullStudentDocForTx(raw, updated);
          // tx.set() without merge replaces the whole document, so omitting these keys removes them
          delete fullDoc.lastSettlementId;
          delete fullDoc.lastSettlementInterest;
          tx.set(ref, fullDoc);
          return updated;
        });
      }));
      results.forEach(r => { if (r) restored.push(r); });
    }

    const classFields: Partial<ClassEconomyState> = {
      currentRound: last.prevRound,
      depositInterestRate: last.prevDepositRate,
      newsMessage: last.prevNewsMessage,
      stocks: last.prevStocks,
      // The undone scheduled run was 'executing' when captured; mark it cancelled so the teacher decides
      // (re-save its time or press "지금 즉시 실행") instead of it being stuck or silently re-running.
      scheduledScenarios: (last.prevScenarios || []).map((sc: ScheduledRoundScenario) =>
        sc.status === 'executing' ? { ...sc, status: 'cancelled', updatedAt: new Date().toISOString() } : sc
      )
    };
    await setDoc(
      classRef,
      { ...cleanFirestoreData({ ...classFields, updatedAt: new Date().toISOString() }), lastSettlement: deleteField() },
      { merge: true }
    );
    restored.sort((a, b) => (a.number || 0) - (b.number || 0));
    return { ok: true, students: restored, classFields };
  } catch (err) {
    console.warn('runAtomicUndoSettlement error:', err);
    return { ok: false, error: '정산 되돌리기 중 오류가 발생했습니다. 인터넷 연결을 확인해 주세요.' };
  }
}

/**
 * Atomic Fine or Reward:
 * Runs per-student Firestore runTransaction against live balances & live stock prices!
 */
export async function runAtomicFineOrReward(
  classCode: string,
  type: 'fine' | 'reward',
  amount: number,
  reason: string,
  targetStudentIds: string[],
  fallbackStudents: Student[],
  fallbackStocks: StockInfo[],
  currencyUnit: string = '원',
  currentRound: number = 1
): Promise<{
  ok: boolean;
  summary?: FineRewardResultSummary;
  updatedStudentsMap?: Record<string, Student>;
  transactions?: Transaction[];
  failedStudentIds?: string[];
  fallbackToLocal?: boolean;
  error?: string;
}> {
  const roundAmount = Math.max(1, toSafeInt(amount, 0));
  if (!classCode || targetStudentIds.length === 0 || roundAmount <= 0) {
    return { ok: false, error: '상벌금 적용 대상 또는 금액이 올바르지 않습니다.' };
  }
  if (isFirestoreQuotaExceeded()) {
    return { ok: false, fallbackToLocal: true };
  }

  try {
    const classSnap = await getDoc(doc(db, 'classes', classCode));
    const classData = classSnap.exists() ? classSnap.data() : null;
    const liveStocks: StockInfo[] =
      Array.isArray(classData?.stocks) && classData.stocks.length > 0
        ? classData.stocks
        : fallbackStocks;
    const activeRound = classData?.currentRound ?? currentRound;
    const effectiveReason = reason.trim() || (type === 'reward' ? '학급 활동 상금' : '학급 규칙 위반 벌금');

    const updatedStudentsMap: Record<string, Student> = {};
    const generatedTxs: Transaction[] = [];
    const records: StudentFineRewardRecord[] = [];
    const nowTime = new Date().toISOString().replace('T', ' ').substring(0, 16);

    let totalCashDeducted = 0;
    let totalSavingsDeducted = 0;
    let totalStockLiquidated = 0;
    let totalNewDebt = 0;
    let totalDebtRepaid = 0;

    // Execute per-student atomic transactions in parallel chunks of 10.
    // allSettled: one student's network failure must not cause the WHOLE batch to be re-applied
    // (which previously double-charged the students whose transactions had already committed).
    const failedStudentIds: string[] = [];
    const chunkSize = 10;
    for (let i = 0; i < targetStudentIds.length; i += chunkSize) {
      const chunk = targetStudentIds.slice(i, i + chunkSize);
      const settled = await Promise.allSettled(
        chunk.map(async (studentId) => {
          const fallbackSt = fallbackStudents.find(s => s.id === studentId);
          const studentRef = doc(db, 'classes', classCode, 'students', studentId);

          const res = await runTransaction(db, async (tx) => {
            const snap = await tx.get(studentRef);
            const s = snap.exists()
              ? sanitizeFirestoreStudent(snap.data(), studentId)
              : (fallbackSt ? sanitizeFirestoreStudent(fallbackSt, studentId) : null);
            if (!s) return null;

            const liveCash = toSafeInt(s.cash);
            const liveSavings = toSafeInt(s.savings);
            const liveDebt = toSafeInt(s.debt);
            const liveShares = sanitizeStockSharesMap(s.stockShares);

            if (type === 'reward') {
              let debtRepaid = 0;
              let cashAdded = roundAmount;
              if (liveDebt > 0) {
                debtRepaid = Math.min(liveDebt, roundAmount);
                cashAdded = roundAmount - debtRepaid;
              }
              const newDebt = liveDebt - debtRepaid;
              const newCash = liveCash + cashAdded;

              let desc = `[상금] ${effectiveReason} (+${roundAmount.toLocaleString()}${currencyUnit})`;
              let activity = `상금 +${roundAmount.toLocaleString()}${currencyUnit}`;
              if (debtRepaid > 0) {
                if (cashAdded > 0) {
                  desc = `[상금] ${effectiveReason} (+${roundAmount.toLocaleString()}${currencyUnit}: 부채 상환 ${debtRepaid.toLocaleString()}${currencyUnit}, 잔여 현금 +${cashAdded.toLocaleString()}${currencyUnit})`;
                  activity = `상금 지급 (부채 -${debtRepaid.toLocaleString()}${currencyUnit}, 현금 +${cashAdded.toLocaleString()}${currencyUnit})`;
                } else {
                  desc = `[상금] ${effectiveReason} (+${roundAmount.toLocaleString()}${currencyUnit}: 전액 부채 상환, 남은 빚 ${newDebt.toLocaleString()}${currencyUnit})`;
                  activity = `상금 전액 부채 상환 (-${debtRepaid.toLocaleString()}${currencyUnit})`;
                }
              }

              const updated: Student = {
                ...s,
                cash: newCash,
                debt: newDebt,
                recentActivity: activity,
                balanceVersion: (s.balanceVersion || 0) + 1,
                updatedAtMs: Date.now()
              };
              const rawRewardExisting = snap.exists() ? (snap.data() as Record<string, any>) : undefined;
              tx.set(studentRef, buildFullStudentDocForTx(rawRewardExisting, updated));

              const record: StudentFineRewardRecord = {
                studentId: s.id,
                studentName: s.name,
                studentNumber: s.number,
                type: 'reward',
                amount: roundAmount,
                cashDeducted: 0,
                savingsDeducted: 0,
                stockLiquidatedAmt: 0,
                liquidatedStocks: [],
                newDebtIncurred: 0,
                debtRepaid,
                finalDebt: newDebt,
                finalCash: newCash,
                finalSavings: liveSavings
              };

              return { updated, record, txDesc: desc, debtRepaid, cashDeducted: 0, savingsDeducted: 0, stockLiquidatedAmt: 0, newDebtIncurred: 0 };
            }

            // FINE LOGIC: CASH -> SAVINGS -> STOCKS -> DEBT
            let remainingFine = roundAmount;
            let cashDeducted = 0;
            let savingsDeducted = 0;
            let stockLiquidatedAmt = 0;
            let newDebtIncurred = 0;
            const liquidatedStocks: LiquidatedStockItem[] = [];

            if (liveCash >= remainingFine) {
              cashDeducted = remainingFine;
              remainingFine = 0;
            } else {
              cashDeducted = liveCash;
              remainingFine -= liveCash;
            }
            const updatedCash = liveCash - cashDeducted;

            if (remainingFine > 0) {
              if (liveSavings >= remainingFine) {
                savingsDeducted = remainingFine;
                remainingFine = 0;
              } else {
                savingsDeducted = liveSavings;
                remainingFine -= liveSavings;
              }
            }
            const updatedSavings = liveSavings - savingsDeducted;

            const updatedShares: Record<string, number> = { ...liveShares };
            if (remainingFine > 0 && liveStocks.length > 0) {
              for (const st of liveStocks) {
                if (remainingFine <= 0) break;
                const sharesHeld = toSafeShares(updatedShares[st.id] || 0);
                const price = st.currentPrice || 0;
                if (sharesHeld > 0 && price > 0) {
                  const holdingVal = calcSellReturnFromShares(sharesHeld, price);
                  if (holdingVal <= 0) continue;
                  if (holdingVal <= remainingFine) {
                    stockLiquidatedAmt += holdingVal;
                    remainingFine -= holdingVal;
                    updatedShares[st.id] = 0;
                    liquidatedStocks.push({
                      stockId: st.id,
                      stockName: st.name,
                      shares: sharesHeld,
                      amount: holdingVal
                    });
                  } else {
                    const soldVal = remainingFine;
                    const actualSold = Math.min(sharesHeld, calcSellSharesFromAmount(soldVal, price));
                    stockLiquidatedAmt += soldVal;
                    remainingFine = 0;
                    updatedShares[st.id] = toSafeShares(sharesHeld - actualSold);
                    liquidatedStocks.push({
                      stockId: st.id,
                      stockName: st.name,
                      shares: actualSold,
                      amount: soldVal
                    });
                  }
                }
              }
            }

            if (remainingFine > 0) {
              newDebtIncurred = remainingFine;
              remainingFine = 0;
            }
            const finalDebt = liveDebt + newDebtIncurred;

            const breakdownParts: string[] = [];
            if (cashDeducted > 0) breakdownParts.push(`현금 -${cashDeducted.toLocaleString()}${currencyUnit}`);
            if (savingsDeducted > 0) breakdownParts.push(`저축 자동인출 -${savingsDeducted.toLocaleString()}${currencyUnit}`);
            if (stockLiquidatedAmt > 0) {
              const stockNamesDetail = liquidatedStocks
                .map(d => `${d.stockName} ${Number.isInteger(d.shares) ? `${d.shares}주` : `${parseFloat(d.shares.toFixed(4))}주`}`)
                .join(', ');
              breakdownParts.push(`주식 자동매각 -${stockLiquidatedAmt.toLocaleString()}${currencyUnit}(${stockNamesDetail})`);
            }
            if (newDebtIncurred > 0) breakdownParts.push(`부채(빚) +${newDebtIncurred.toLocaleString()}${currencyUnit} 발생`);

            const breakdownStr = breakdownParts.length > 0 ? ` (${breakdownParts.join(', ')})` : '';
            const txDesc = `[벌금] ${effectiveReason} (-${roundAmount.toLocaleString()}${currencyUnit})${breakdownStr}`;

            let activityStr = `벌금 -${roundAmount.toLocaleString()}${currencyUnit}`;
            if (newDebtIncurred > 0) {
              activityStr = `벌금 부과 (부채 +${newDebtIncurred.toLocaleString()}${currencyUnit} 발생)`;
            } else if (stockLiquidatedAmt > 0) {
              activityStr = `벌금 부과 (주식 ${stockLiquidatedAmt.toLocaleString()}${currencyUnit} 자동매각)`;
            } else if (savingsDeducted > 0) {
              activityStr = `벌금 부과 (저축 ${savingsDeducted.toLocaleString()}${currencyUnit} 인출)`;
            }

            const updated: Student = {
              ...s,
              cash: updatedCash,
              savings: updatedSavings,
              stockShares: sanitizeStockSharesMap(updatedShares),
              debt: finalDebt,
              recentActivity: activityStr,
              balanceVersion: (s.balanceVersion || 0) + 1,
              updatedAtMs: Date.now()
            };
            const rawFineExisting = snap.exists() ? (snap.data() as Record<string, any>) : undefined;
            tx.set(studentRef, buildFullStudentDocForTx(rawFineExisting, updated));

            const record: StudentFineRewardRecord = {
              studentId: s.id,
              studentName: s.name,
              studentNumber: s.number,
              type: 'fine',
              amount: roundAmount,
              cashDeducted,
              savingsDeducted,
              stockLiquidatedAmt,
              liquidatedStocks,
              newDebtIncurred,
              debtRepaid: 0,
              finalDebt,
              finalCash: updatedCash,
              finalSavings: updatedSavings
            };

            return { updated, record, txDesc, debtRepaid: 0, cashDeducted, savingsDeducted, stockLiquidatedAmt, newDebtIncurred };
          });

          if (res) {
            updatedStudentsMap[res.updated.id] = res.updated;
            records.push(res.record);
            totalCashDeducted += res.cashDeducted;
            totalSavingsDeducted += res.savingsDeducted;
            totalStockLiquidated += res.stockLiquidatedAmt;
            totalNewDebt += res.newDebtIncurred;
            totalDebtRepaid += res.debtRepaid;

            generatedTxs.push({
              id: `tx-${type}-${Date.now()}-${Math.random().toString(36).substring(2, 5)}`,
              studentId: res.updated.id,
              studentName: res.updated.name,
              type,
              amount: roundAmount,
              description: res.txDesc,
              round: activeRound,
              timestamp: nowTime
            });
          }
        })
      );
      settled.forEach((r, idx) => {
        if (r.status === 'rejected') {
          failedStudentIds.push(chunk[idx]);
          console.warn('Fine/reward failed for student', chunk[idx], r.reason);
        }
      });
    }

    records.sort((a, b) => (a.studentNumber || 0) - (b.studentNumber || 0));

    return {
      ok: true,
      summary: {
        type,
        amount: roundAmount,
        reason: effectiveReason,
        targetCount: records.length,
        totalCashDeducted,
        totalSavingsDeducted,
        totalStockLiquidated,
        totalNewDebt,
        totalDebtRepaid,
        records
      },
      updatedStudentsMap,
      transactions: generatedTxs,
      failedStudentIds
    };
  } catch (err: any) {
    if (isQuotaOrNetworkFailure(err)) {
      return { ok: false, fallbackToLocal: true };
    }
    console.warn('runAtomicFineOrReward error:', err);
    return { ok: false, error: '상벌금 처리 중 오류가 발생했습니다.' };
  }
}

/**
 * Atomic Claim for Scheduled Round Scenario Execution:
 * Prevents multiple open clients (teacher + 25 students) from executing the same scheduled round twice!
 */
export async function claimScheduledScenarioExecution(
  classCode: string,
  scenarioId: string,
  forceManualTrigger: boolean = false
): Promise<{ claimed: boolean; scenario?: ScheduledRoundScenario; fallbackToLocal?: boolean }> {
  if (!classCode || !scenarioId) return { claimed: false };
  if (isFirestoreQuotaExceeded()) return { claimed: false, fallbackToLocal: true };
  try {
    const classRef = doc(db, 'classes', classCode);
    const result = await runTransaction(db, async (tx) => {
      const snap = await tx.get(classRef);
      if (!snap.exists()) return { claimed: false as const };
      const data = snap.data();
      const scenarios: ScheduledRoundScenario[] = Array.isArray(data?.scheduledScenarios)
        ? data.scheduledScenarios
        : [];
      const idx = scenarios.findIndex(s => s.id === scenarioId);
      if (idx === -1) return { claimed: false as const };

      const target = scenarios[idx];
      // A run that died mid-way (tab closed / undone) leaves 'executing' forever: treat it as runnable after a while.
      const staleExecuting = target.status === 'executing' && isStaleExecuting(target);
      const runnable = target.status === 'pending' || staleExecuting || (forceManualTrigger && target.status !== 'executing');
      if (!runnable) return { claimed: false as const };
      if (!forceManualTrigger && Date.now() < target.scheduledAtMs) return { claimed: false as const };

      // Avoid double advancing past targetRound if already reached
      const currentRound = Number(data?.currentRound || 1);
      if (currentRound >= target.targetRound) {
        // Mark executed so it stops re-triggering
        const updatedScenarios = scenarios.map(s =>
          s.id === scenarioId ? { ...s, status: 'executed' as const, executedAt: new Date().toISOString() } : s
        );
        tx.update(classRef, { scheduledScenarios: cleanFirestoreData(updatedScenarios) });
        return { claimed: false as const };
      }

      const claimedScenario: ScheduledRoundScenario = {
        ...target,
        status: 'executing',
        updatedAt: new Date().toISOString()
      };
      const updatedScenarios = scenarios.map(s => (s.id === scenarioId ? claimedScenario : s));
      tx.update(classRef, { scheduledScenarios: cleanFirestoreData(updatedScenarios) });
      return { claimed: true as const, scenario: claimedScenario };
    });

    return result;
  } catch (err: any) {
    if (isQuotaOrNetworkFailure(err)) {
      return { claimed: false, fallbackToLocal: true };
    }
    console.warn('claimScheduledScenarioExecution error:', err);
    return { claimed: false };
  }
}

export const SCENARIO_EXECUTING_STALE_MS = 2 * 60 * 1000;
export function isStaleExecuting(sc: ScheduledRoundScenario): boolean {
  const t = Date.parse(sc.updatedAt || '');
  return !Number.isFinite(t) || Date.now() - t > SCENARIO_EXECUTING_STALE_MS;
}

export async function resetScheduledScenarioToPending(classCode: string, scenarioId: string): Promise<void> {
  if (!classCode || !scenarioId || isFirestoreQuotaExceeded()) return;
  try {
    const classRef = doc(db, 'classes', classCode);
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(classRef);
      if (!snap.exists()) return;
      const scenarios: ScheduledRoundScenario[] = Array.isArray(snap.data()?.scheduledScenarios)
        ? snap.data()!.scheduledScenarios
        : [];
      const updated = scenarios.map(s =>
        s.id === scenarioId && s.status === 'executing'
          ? { ...s, status: 'pending' as const, updatedAt: new Date().toISOString() }
          : s
      );
      tx.update(classRef, { scheduledScenarios: cleanFirestoreData(updated) });
    });
  } catch (err) {
    console.warn('resetScheduledScenarioToPending error:', err);
  }
}

/**
 * Targeted class-document update: writes ONLY the given top-level fields.
 * Use this instead of syncClassToFirestore(wholeLocalState) so one setting change can never roll back
 * other fields (round, stock prices, scheduled scenarios...) with a stale local copy.
 */
export async function updateClassFieldsInFirestore(
  classCode: string,
  fields: Partial<ClassEconomyState>
): Promise<boolean> {
  if (!classCode || !fields) return false;
  const { students: _s, transactions: _t, undoAvailableUntil: _u, ...rest } = fields as any;
  const payload = cleanFirestoreData({ ...rest, updatedAt: new Date().toISOString() });
  if (Object.keys(payload).length <= 1) return true;
  try {
    await setDoc(doc(db, 'classes', classCode), payload, { merge: true });
    return true;
  } catch (err) {
    checkAndHandleFirestoreError(err);
    console.warn('updateClassFieldsInFirestore error:', err);
    return false;
  }
}

/**
 * Atomic coupon status change by a student (request use / cancel request).
 * Reads the LIVE coupon list so it never overwrites cash/savings/stocks with stale device data.
 */
export async function runAtomicStudentCouponRequest(
  classCode: string,
  studentId: string,
  couponId: string,
  mode: 'request' | 'cancel'
): Promise<AtomicStudentResult> {
  if (!classCode || !studentId || !couponId) return { ok: false, error: '쿠폰 정보가 올바르지 않습니다.' };
  try {
    const ref = doc(db, 'classes', classCode, 'students', studentId);
    const committed = await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) throw new BusinessRuleError('학생 정보를 찾을 수 없습니다.');
      const raw = snap.data() as Record<string, any>;
      const coupons: Coupon[] = Array.isArray(raw.couponsOwned) ? raw.couponsOwned : [];
      const target = coupons.find(c => c.id === couponId);
      if (!target) throw new BusinessRuleError('쿠폰을 찾을 수 없습니다.');
      if (target.teacherConfirmed) throw new BusinessRuleError('이미 사용 완료된 쿠폰입니다.');
      const now = new Date();
      const formattedDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const nextCoupons = coupons.map(c => {
        if (c.id !== couponId) return c;
        if (mode === 'request') return { ...c, requestedUse: true, requestedAt: formattedDate, used: false };
        const { requestedAt, ...rest } = c;
        return { ...rest, requestedUse: false, used: false };
      });
      const activity = mode === 'request'
        ? `쿠폰 사용 신청 (${target.name || '쿠폰'})`
        : `쿠폰 사용 신청 취소 (${target.name || '쿠폰'})`;
      tx.update(ref, cleanFirestoreData({ couponsOwned: nextCoupons, recentActivity: activity }) as any);
      return sanitizeFirestoreStudent({ ...raw, couponsOwned: nextCoupons, recentActivity: activity }, studentId);
    });
    return { ok: true, student: committed };
  } catch (err: any) {
    if (err instanceof BusinessRuleError) return { ok: false, error: err.message };
    checkAndHandleFirestoreError(err);
    console.warn('runAtomicStudentCouponRequest error:', err);
    return { ok: false, error: '인터넷 연결을 확인한 뒤 다시 시도해 주세요.' };
  }
}

// ============================================================================
// SUPER ADMIN (통합 관리자) FIRESTORE HELPERS
// ============================================================================

export interface SuperAdminClassSummary {
  classCode: string;
  className: string;
  teacherName: string;
  teacherEmail: string;
  currentRound: number;
  totalRounds: number;
  updatedAt: string;
  studentCount?: number;
}

export async function fetchAllTeachersFromFirestore(): Promise<TeacherAccount[]> {
  if (isFirestoreQuotaExceeded()) return [];
  try {
    const snap = await getDocs(collection(db, 'teachers'));
    const list: TeacherAccount[] = [];
    snap.forEach((d) => {
      const data = d.data() as TeacherAccount;
      if (data && (data.email || data.teacherId || data.name)) {
        list.push({
          ...data,
          teacherId: data.teacherId || d.id,
          // uid-keyed docs have no password field; legacy docs still carry one until migrated
          uid: data.uid || (data.password === undefined ? d.id : undefined)
        });
      }
    });
    return list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  } catch (err) {
    checkAndHandleFirestoreError(err);
    console.warn('fetchAllTeachersFromFirestore error:', err);
    return [];
  }
}

export async function fetchAllClassesFromFirestore(): Promise<SuperAdminClassSummary[]> {
  if (isFirestoreQuotaExceeded()) return [];
  try {
    const snap = await getDocs(collection(db, 'classes'));
    const list: SuperAdminClassSummary[] = [];
    snap.forEach((d) => {
      const data = d.data() as any;
      if (data) {
        list.push({
          classCode: data.classCode || d.id,
          className: data.className || '우리반',
          teacherName: data.teacherName || '',
          teacherEmail: data.teacherEmail || '',
          currentRound: Number(data.currentRound) || 1,
          totalRounds: Number(data.totalRounds) || 10,
          updatedAt: data.updatedAt || ''
        });
      }
    });
    return list.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  } catch (err) {
    checkAndHandleFirestoreError(err);
    console.warn('fetchAllClassesFromFirestore error:', err);
    return [];
  }
}

export async function fetchClassStudentsForSuperAdmin(classCode: string): Promise<Student[]> {
  if (!classCode || isFirestoreQuotaExceeded()) return [];
  try {
    const snap = await getDocs(collection(db, 'classes', classCode, 'students'));
    const raw: Student[] = [];
    snap.forEach((d) => {
      raw.push(d.data() as Student);
    });
    return deduplicateStudents(raw).unique.sort((a, b) => (a.number || 0) - (b.number || 0));
  } catch (err) {
    checkAndHandleFirestoreError(err);
    console.warn('fetchClassStudentsForSuperAdmin error:', err);
    return [];
  }
}

export async function fetchClassFullSnapshotFromFirestore(classCode: string): Promise<{
  classState: Partial<ClassEconomyState> | null;
  students: Student[];
  transactions: Transaction[];
}> {
  if (!classCode || isFirestoreQuotaExceeded()) {
    return { classState: null, students: [], transactions: [] };
  }
  try {
    const [classSnap, studentsSnap, txSnap] = await Promise.all([
      getDoc(doc(db, 'classes', classCode)),
      getDocs(collection(db, 'classes', classCode, 'students')),
      getDocs(query(collection(db, 'classes', classCode, 'transactions'), orderBy('timestamp', 'desc'), limit(200)))
    ]);

    const classState = classSnap.exists() ? (classSnap.data() as Partial<ClassEconomyState>) : null;
    const rawStudents: Student[] = [];
    studentsSnap.forEach((d) => rawStudents.push(d.data() as Student));
    const students = deduplicateStudents(rawStudents).unique.sort((a, b) => (a.number || 0) - (b.number || 0));

    const transactions: Transaction[] = [];
    txSnap.forEach((d) => transactions.push(d.data() as Transaction));

    return { classState, students, transactions };
  } catch (err) {
    checkAndHandleFirestoreError(err);
    console.warn('fetchClassFullSnapshotFromFirestore error:', err);
    return { classState: null, students: [], transactions: [] };
  }
}

export async function deleteTeacherFromFirestore(teacherId: string): Promise<boolean> {
  if (!teacherId) return false;
  try {
    const docId = teacherId.replace(/[@.]/g, '_');
    await Promise.all([
      deleteDoc(doc(db, 'teachers', docId)).catch(() => {}),
      deleteDoc(doc(db, 'teachers', teacherId)).catch(() => {})
    ]);
    return true;
  } catch (err) {
    console.warn('deleteTeacherFromFirestore error:', err);
    return false;
  }
}

export async function deleteClassCompletelyFromFirestore(classCode: string): Promise<boolean> {
  if (!classCode) return false;
  try {
    const studentsSnap = await getDocs(collection(db, 'classes', classCode, 'students'));
    const txSnap = await getDocs(collection(db, 'classes', classCode, 'transactions'));
    const batch = writeBatch(db);
    let ops = 0;
    studentsSnap.forEach((d) => {
      batch.delete(d.ref);
      ops++;
    });
    txSnap.forEach((d) => {
      if (ops < 450) {
        batch.delete(d.ref);
        ops++;
      }
    });
    batch.delete(doc(db, 'classes', classCode));
    await batch.commit();
    return true;
  } catch (err) {
    console.warn('deleteClassCompletelyFromFirestore error:', err);
    return false;
  }
}


