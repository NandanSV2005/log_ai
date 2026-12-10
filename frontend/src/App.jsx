import React, { useEffect, useState } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from './contexts/AuthContext';
import { HeaderNav } from './components/common/HeaderNav';
import { Footer } from './components/common/Footer';
import { CopilotWidget } from './components/copilot/CopilotWidget';
import { OrbitalBootLoader } from './components/common/SocLoaders';

import { LandingPage } from './pages/LandingPage';
import { LoginPage } from './pages/LoginPage';
import { RegisterPage } from './pages/RegisterPage';
import { DashboardPage } from './pages/DashboardPage';
import { LogExplorerPage } from './pages/LogExplorerPage';
import { ForensicsPage } from './pages/ForensicsPage';
import { InvestigationReportPage } from './pages/InvestigationReportPage';
import { EventDetailPage } from './pages/EventDetailPage';
import { StreamDetailPage } from './pages/StreamDetailPage';
import { RuleStudioPage } from './pages/RuleStudioPage';
import { SolutionsPage } from './pages/SolutionsPage';
import { ThreatIntelPage } from './pages/ThreatIntelPage';
import { SettingsPage } from './pages/SettingsPage';

function ProtectedRoute({ children }) {
  const { isAuthenticated } = useAuth();
  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }
  return children;
}

export default function App() {
  const [airGapped, setAirGapped] = useState(true);
  const [pollingInterval, setPollingInterval] = useState(2000);
  const [isBooting, setIsBooting] = useState(() => {
    if (typeof sessionStorage === 'undefined') return false;
    return !sessionStorage.getItem('logai_booted');
  });
  const [bootProgress, setBootProgress] = useState(32);
  const location = useLocation();

  useEffect(() => {
    if (!isBooting) return undefined;
    const t1 = setTimeout(() => setBootProgress(78), 220);
    const t2 = setTimeout(() => setBootProgress(100), 460);
    const t3 = setTimeout(() => {
      setIsBooting(false);
      try {
        sessionStorage.setItem('logai_booted', '1');
      } catch {
        // ignore storage restrictions
      }
    }, 680);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
      clearTimeout(t3);
    };
  }, [isBooting]);

  const handleSkipBoot = () => {
    setIsBooting(false);
    try {
      sessionStorage.setItem('logai_booted', '1');
    } catch {
      // ignore
    }
  };

  // Check if current route is a public standalone page (Landing, Login, Register, Signin)
  const isPublicRoute = ['/', '/login', '/signin', '/register'].includes(location.pathname);

  return (
    <div className="min-h-screen bg-background text-text-primary flex flex-col font-sans transition-colors duration-200">
      <OrbitalBootLoader
        isVisible={isBooting}
        progress={bootProgress}
        statusText="INITIALIZING OCSF v1.1 ENGINE"
        onSkip={handleSkipBoot}
      />
      {!isPublicRoute && (
        <HeaderNav
          airGapped={airGapped}
          setAirGapped={setAirGapped}
          pollingInterval={pollingInterval}
        />
      )}

      <main className={`flex-1 ${!isPublicRoute ? 'max-w-7xl mx-auto w-full px-4 sm:px-6 lg:px-8 py-6' : ''}`}>
        <Routes>
          <Route path="/" element={<LandingPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/signin" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />

          <Route
            path="/dashboard"
            element={
              <ProtectedRoute>
                <DashboardPage pollingInterval={pollingInterval} />
              </ProtectedRoute>
            }
          />
          <Route
            path="/stream/:id"
            element={
              <ProtectedRoute>
                <StreamDetailPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/log-explorer"
            element={
              <ProtectedRoute>
                <LogExplorerPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/events/:hash"
            element={
              <ProtectedRoute>
                <EventDetailPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/forensics"
            element={
              <ProtectedRoute>
                <ForensicsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/forensics/investigation/:incidentId"
            element={
              <ProtectedRoute>
                <InvestigationReportPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/rule-studio"
            element={
              <ProtectedRoute>
                <RuleStudioPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/solutions"
            element={
              <ProtectedRoute>
                <SolutionsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/threat-intel"
            element={
              <ProtectedRoute>
                <ThreatIntelPage airGapped={airGapped} />
              </ProtectedRoute>
            }
          />
          <Route
            path="/settings"
            element={
              <ProtectedRoute>
                <SettingsPage
                  pollingInterval={pollingInterval}
                  setPollingInterval={setPollingInterval}
                  airGapped={airGapped}
                  setAirGapped={setAirGapped}
                />
              </ProtectedRoute>
            }
          />

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>

      {!isPublicRoute && <Footer />}
      {!isPublicRoute && <CopilotWidget airGapped={airGapped} />}
    </div>
  );
}
