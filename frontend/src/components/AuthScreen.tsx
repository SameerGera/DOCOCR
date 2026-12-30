import { useState, type FormEvent } from 'react';
import { motion } from 'framer-motion';
import {
  AlertCircle,
  Eye,
  EyeOff,
  KeyRound,
  LogIn,
  Monitor,
  Moon,
  ScanLine,
  Sun,
  UserPlus,
} from 'lucide-react';
import { ApiError, loginAccount, registerAccount } from '../api/client';
import type { ThemePreference } from '../hooks/useTheme';
import type { UserPublic } from '../types/prescription';

interface AuthScreenProps {
  registrationCodeRequired: boolean;
  persistenceIssues?: string[];
  themePref: ThemePreference;
  onCycleTheme: () => void;
  onAuthenticated: (user: UserPublic) => void;
}

type AuthMode = 'login' | 'register';

export default function AuthScreen({
  registrationCodeRequired,
  persistenceIssues = [],
  themePref,
  onCycleTheme,
  onAuthenticated,
}: AuthScreenProps) {
  const [mode, setMode] = useState<AuthMode>('login');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ThemeIcon = themePref === 'dark' ? Moon : themePref === 'light' ? Sun : Monitor;
  const themeLabel =
    themePref === 'dark' ? 'Dark' : themePref === 'light' ? 'Light' : 'System';

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setError(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);

    const cleanedUsername = username.trim().toLowerCase();
    if (!cleanedUsername) {
      setError('Please enter your username.');
      return;
    }
    if (!password) {
      setError('Please enter your password.');
      return;
    }

    if (mode === 'register') {
      if (password.length < 8) {
        setError('Password must be at least 8 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
      if (registrationCodeRequired && !inviteCode.trim()) {
        setError('Please enter your invite code to create an account.');
        return;
      }
    }

    setIsSubmitting(true);
    try {
      const user =
        mode === 'login'
          ? await loginAccount({ username: cleanedUsername, password })
          : await registerAccount({
              username: cleanedUsername,
              password,
              display_name: displayName.trim() || undefined,
              invite_code: registrationCodeRequired ? inviteCode.trim() : undefined,
            });
      onAuthenticated(user);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else if (err instanceof Error && err.message) {
        setError(err.message);
      } else {
        setError('Authentication failed. Please try again.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="relative flex min-h-dvh flex-col justify-center bg-zinc-50 px-4 py-8 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <div className="absolute right-4 top-4">
        <button
          type="button"
          onClick={onCycleTheme}
          aria-label={`Theme: ${themeLabel}. Click to switch.`}
          title={`Theme: ${themeLabel}`}
          className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          <ThemeIcon className="h-3.5 w-3.5" />
          <span>{themeLabel}</span>
        </button>
      </div>

      <motion.div
        initial={{ opacity: 0, y: 14, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
        className="mx-auto w-full max-w-sm space-y-5"
      >
        {persistenceIssues.length > 0 && (
          <div
            role="alert"
            className="space-y-1.5 rounded-xl border border-red-200 bg-red-50 p-3 text-left text-xs text-red-900 dark:border-red-500/25 dark:bg-red-500/10 dark:text-red-200"
          >
            <div className="flex items-center gap-1.5 font-semibold">
              <AlertCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
              <span>Ephemeral Server Storage Warning</span>
            </div>
            <ul className="list-disc space-y-1 pl-5 text-[11px] leading-snug">
              {persistenceIssues.map((issue, idx) => (
                <li key={idx}>{issue}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex flex-col items-center gap-2.5 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-teal-600 text-white shadow-sm">
            <ScanLine className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
              Rx Digitizer
            </h1>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
              Sign in to access your private prescriptions &amp; API keys
            </p>
          </div>
        </div>

        <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800/80 dark:bg-[#111113]">
          <div
            role="tablist"
            aria-label="Authentication Mode"
            className="mb-5 grid grid-cols-2 rounded-lg border border-zinc-200 bg-zinc-100 p-1 dark:border-zinc-800 dark:bg-zinc-900"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'login'}
              onClick={() => switchMode('login')}
              className={`inline-flex min-h-[38px] items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 text-xs font-medium transition ${
                mode === 'login'
                  ? 'bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-zinc-100'
                  : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200'
              }`}
            >
              <LogIn className="h-3.5 w-3.5 shrink-0" />
              <span>Sign In</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={mode === 'register'}
              onClick={() => switchMode('register')}
              className={`inline-flex min-h-[38px] items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 text-xs font-medium transition ${
                mode === 'register'
                  ? 'bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-zinc-100'
                  : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200'
              }`}
            >
              <UserPlus className="h-3.5 w-3.5 shrink-0" />
              <span>Create Account</span>
            </button>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
            <div>
              <label
                htmlFor="auth-username"
                className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400"
              >
                Username
              </label>
              <input
                id="auth-username"
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="e.g. dr.sharma"
                className="min-h-[42px] w-full rounded-lg border border-zinc-200 bg-zinc-100/70 px-3 py-2 text-base text-zinc-900 placeholder:text-zinc-400 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:text-sm dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:bg-zinc-900"
              />
            </div>

            {mode === 'register' && (
              <div>
                <label
                  htmlFor="auth-display-name"
                  className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400"
                >
                  Display Name <span className="font-normal normal-case text-zinc-400 dark:text-zinc-500">(optional)</span>
                </label>
                <input
                  id="auth-display-name"
                  type="text"
                  autoComplete="name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="e.g. Dr. Sharma"
                  className="min-h-[42px] w-full rounded-lg border border-zinc-200 bg-zinc-100/70 px-3 py-2 text-base text-zinc-900 placeholder:text-zinc-400 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:text-sm dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:bg-zinc-900"
                />
              </div>
            )}

            <div>
              <label
                htmlFor="auth-password"
                className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400"
              >
                Password
              </label>
              <div className="relative">
                <input
                  id="auth-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder={mode === 'register' ? 'Minimum 8 characters' : 'Enter password'}
                  className="min-h-[42px] w-full rounded-lg border border-zinc-200 bg-zinc-100/70 py-2 pl-3 pr-11 text-base text-zinc-900 placeholder:text-zinc-400 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:text-sm dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:bg-zinc-900"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-1 top-1/2 inline-flex min-h-[34px] min-w-[34px] -translate-y-1/2 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {mode === 'register' && (
              <div>
                <label
                  htmlFor="auth-confirm-password"
                  className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400"
                >
                  Confirm Password
                </label>
                <input
                  id="auth-confirm-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="Re-enter password"
                  className="min-h-[42px] w-full rounded-lg border border-zinc-200 bg-zinc-100/70 px-3 py-2 text-base text-zinc-900 placeholder:text-zinc-400 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:text-sm dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:bg-zinc-900"
                />
              </div>
            )}

            {mode === 'register' && registrationCodeRequired && (
              <div>
                <label
                  htmlFor="auth-invite-code"
                  className="mb-1 flex items-center gap-1 text-[11px] font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400"
                >
                  <KeyRound className="h-3 w-3" />
                  <span>Invite Code</span>
                </label>
                <input
                  id="auth-invite-code"
                  type="password"
                  autoComplete="off"
                  value={inviteCode}
                  onChange={(e) => {
                    setInviteCode(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="Enter clinic invite code"
                  className="min-h-[42px] w-full rounded-lg border border-zinc-200 bg-zinc-100/70 px-3 py-2 text-base text-zinc-900 placeholder:text-zinc-400 focus:border-teal-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-teal-500/30 sm:text-sm dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:bg-zinc-900"
                />
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800 dark:border-red-500/25 dark:bg-red-500/10 dark:text-red-300"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={isSubmitting}
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-teal-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-70"
            >
              {mode === 'login' ? (
                <>
                  <LogIn className="h-4 w-4" />
                  <span>{isSubmitting ? 'Signing In...' : 'Sign In'}</span>
                </>
              ) : (
                <>
                  <UserPlus className="h-4 w-4" />
                  <span>{isSubmitting ? 'Creating Account...' : 'Create Account'}</span>
                </>
              )}
            </button>
          </form>
        </div>

        <p className="text-center text-[11px] text-zinc-500 dark:text-zinc-500">
          Your session uses a secure HttpOnly cookie. Patient records &amp; LLM keys are strictly isolated per account.
        </p>
      </motion.div>
    </div>
  );
}
