import React, { Suspense, lazy } from 'react';
import { ClassEconomyProvider, useClassEconomy } from './context/ClassEconomyContext';
import { HeaderRoleSwitcher } from './components/HeaderRoleSwitcher';

// Each role only downloads its own screen (students no longer load the large teacher admin bundle)
const StudentDashboard = lazy(() => import('./components/StudentDashboard').then(m => ({ default: m.StudentDashboard })));
const TeacherAdmin = lazy(() => import('./components/TeacherAdmin').then(m => ({ default: m.TeacherAdmin })));
const LoginView = lazy(() => import('./components/LoginView').then(m => ({ default: m.LoginView })));
const SuperAdminDashboard = lazy(() => import('./components/SuperAdminDashboard').then(m => ({ default: m.SuperAdminDashboard })));

const ScreenLoading: React.FC = () => (
  <div className="flex items-center justify-center py-24 text-sm font-bold text-[#1a1a1a]/50">불러오는 중...</div>
);

const MainContent: React.FC = () => {
  const { role, lastActionError, clearLastActionError } = useClassEconomy();
  // Students see errors inside each modal; teachers had no place where server errors were shown.
  const showGlobalError = !!lastActionError && (role === 'teacher' || role === 'super_admin');

  return (
    <div className="min-h-screen bg-[#f7f9fb] font-sans">
      <HeaderRoleSwitcher />
      {showGlobalError && (
        <div
          role="alert"
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[100] w-[calc(100%-32px)] max-w-lg bg-[#b3261e] text-white text-sm font-bold px-4 py-3 rounded-sm shadow-2xl flex items-start gap-3"
        >
          <span className="flex-1 leading-relaxed">{lastActionError}</span>
          <button
            onClick={clearLastActionError}
            className="shrink-0 px-2 py-0.5 rounded-2xs bg-white/20 hover:bg-white/30 text-xs"
            aria-label="닫기"
          >
            닫기
          </button>
        </div>
      )}
      <Suspense fallback={<ScreenLoading />}>
        {role === 'student' && <StudentDashboard />}
        {role === 'teacher' && <TeacherAdmin />}
        {role === 'super_admin' && <SuperAdminDashboard />}
        {role === 'guest' && <LoginView />}
      </Suspense>
    </div>
  );
};

export default function App() {
  return (
    <ClassEconomyProvider>
      <MainContent />
    </ClassEconomyProvider>
  );
}
