import { lazy, Suspense, useEffect } from "react";
import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate } from "react-router-dom";
import PropTypes from "prop-types";
import { App as CapacitorApp } from "@capacitor/app";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { AuthModalProvider, useAuthModal } from "./context/AuthModalContext";
import Navbar from "./components/Navbar";
import { track } from "./analytics";
import { getCurrentPosition } from "./utils/geolocation";
import { Capacitor } from "@capacitor/core";
import { markHomeSeen, shouldSkipHome } from "./utils/firstOpen";

const HomePage = lazy(() => import("./pages/HomePage"));
const ForgotPasswordPage = lazy(() => import("./pages/ForgotPasswordPage"));
const ResetPasswordPage = lazy(() => import("./pages/ResetPasswordPage"));
const PlanRoutePage = lazy(() => import("./pages/PlanRoutePage"));
const MyRoutesPage = lazy(() => import("./pages/MyRoutesPage"));
const MyAccountPage = lazy(() => import("./pages/MyAccountPage"));
const MySpotsPage = lazy(() => import("./pages/MySpotsPage"));
const SharedRoutePage = lazy(() => import("./pages/SharedRoutePage"));
const SharedSpotPage = lazy(() => import("./pages/SharedSpotPage"));
const AboutPage = lazy(() => import("./pages/AboutPage"));

// In the phone app, the "to the sun" home page is only for the very first
// open; after that the app opens straight to route planning.
function HomeRoute() {
  const isNative = Capacitor.isNativePlatform();
  const skip = shouldSkipHome({ isNative, storage: localStorage });
  useEffect(() => {
    if (isNative && !skip) markHomeSeen(localStorage);
  }, [isNative, skip]);
  if (skip) return <Navigate to="/plan" replace />;
  return <HomePage />;
}
const PrivacyPolicyPage = lazy(() => import("./pages/PrivacyPolicyPage"));

function ProtectedRoute({ children }) {
  const { isAuthenticated } = useAuth();
  const location = useLocation();
  return isAuthenticated
    ? children
    : <Navigate to="/login" replace state={{ from: location.pathname }} />;
}

ProtectedRoute.propTypes = {
  children: PropTypes.node.isRequired,
};

// /login and /register still work as URLs (password-reset flow, expired
// sessions, old links) but just open the auth modal over the home page.
// Success lands on the protected page the user was sent here from, or /plan.
function AuthRoute({ mode }) {
  const { openAuth } = useAuthModal();
  const location = useLocation();
  const redirectTo = location.state?.from || "/plan";
  useEffect(() => {
    openAuth(mode, { redirectTo });
  }, [mode, redirectTo, openAuth]);
  return <Navigate to="/" replace />;
}

AuthRoute.propTypes = {
  mode: PropTypes.oneOf(["login", "register"]).isRequired,
};

function sunAltitude(lat, lng) {
  const now = new Date();
  const jd = now / 86400000 + 2440587.5;
  const n = jd - 2451545.0;
  const L = (280.46 + 0.9856474 * n) % 360;
  const g = ((357.528 + 0.9856003 * n) % 360) * Math.PI / 180;
  const lam = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * Math.PI / 180;
  const obliquity = 23.439 * Math.PI / 180;
  const dec = Math.asin(Math.sin(obliquity) * Math.sin(lam));
  const ra = Math.atan2(Math.cos(obliquity) * Math.sin(lam), Math.cos(lam)) * (12 / Math.PI);
  const gmst = ((18.697374558 + 24.06570982441908 * n) % 24 + 24) % 24;
  const lha = (((gmst + lng / 15 - ra) % 24) + 24) % 24;
  const ha = lha * 15 * Math.PI / 180;
  const latRad = lat * Math.PI / 180;
  return Math.asin(Math.sin(latRad) * Math.sin(dec) + Math.cos(latRad) * Math.cos(dec) * Math.cos(ha)) * 180 / Math.PI;
}

function Layout() {
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    track("Page View", { path: location.pathname });
  }, [location.pathname]);

  // Universal Links (iOS) / App Links (Android) deliver the full external
  // URL here when the app is opened via one — e.g. a password-reset email
  // link — instead of that URL loading in a browser. A no-op on web, where
  // links already navigate normally.
  useEffect(() => {
    const listenerPromise = CapacitorApp.addListener("appUrlOpen", ({ url }) => {
      try {
        const parsed = new URL(url);
        navigate(parsed.pathname + parsed.search);
      } catch {
        // malformed URL — ignore rather than crash the app
      }
    });
    return () => {
      listenerPromise.then((listener) => listener.remove());
    };
  }, [navigate]);

  useEffect(() => {
    function applyTheme(lat, lng) {
      document.body.classList.toggle("night-mode", sunAltitude(lat, lng) <= 0);
    }

    const lat = parseFloat(localStorage.getItem("bright_lat") || "51.505");
    const lng = parseFloat(localStorage.getItem("bright_lng") || "-0.09");
    applyTheme(lat, lng);

    getCurrentPosition({ timeout: 5000 })
      .then(({ coords }) => applyTheme(coords.latitude, coords.longitude))
      .catch(() => {});
  }, []);

  return (
    <>
      <Navbar />
      <div style={{ width: "100%", flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
        <Suspense fallback={<div style={{ flex: 1, background: "var(--color-bg)" }} />}>
          <Routes>
            <Route path="/" element={<HomeRoute />} />
            <Route path="/about" element={<AboutPage />} />
            <Route path="/privacy" element={<PrivacyPolicyPage />} />
            <Route path="/share/spot/:token" element={<SharedSpotPage />} />
            <Route path="/share/:token" element={<SharedRoutePage />} />
            <Route path="/login" element={<AuthRoute mode="login" />} />
            <Route path="/register" element={<AuthRoute mode="register" />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            {/* Plan Route works anonymously — an account is only needed to
                save a route/spot, not to use the app itself. */}
            <Route path="/plan" element={<PlanRoutePage />} />
            <Route
              path="/my-routes"
              element={
                <ProtectedRoute>
                  <MyRoutesPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/my-spots"
              element={
                <ProtectedRoute>
                  <MySpotsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/my-account"
              element={
                <ProtectedRoute>
                  <MyAccountPage />
                </ProtectedRoute>
              }
            />
          </Routes>
        </Suspense>
      </div>
    </>
  );
}

function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <AuthModalProvider>
          <Layout />
        </AuthModalProvider>
      </BrowserRouter>
    </AuthProvider>
  );
}

export default App;
