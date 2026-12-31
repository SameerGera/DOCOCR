import { useState, type FormEvent } from 'react';
import { motion } from 'framer-motion';
import { AlertCircle, Eye, EyeOff, KeyRound, Monitor, Moon, Sun } from 'lucide-react';
import { ApiError, loginAccount, registerAccount } from '../api/client';
import type { ThemePreference } from '../hooks/useTheme';
import type { UserPublic } from '../types/prescription';
import SukhSaansMark from './SukhSaansMark';

interface AuthScreenProps {
  registrationCodeRequired: boolean;
  persistenceIssues?: string[];
  themePref: ThemePreference;
  onCycleTheme: () => void;
  onAuthenticated: (user: UserPublic) => void;
}

type AuthMode = 'login' | 'register';

const INPUT_CLASS =
  'h-12 w-full px-4 rounded-xl bg-crisp-white border border-soft-sage/50 text-forest-ink placeholder:text-eucalyptus/45 text-[14px] font-medium focus:border-eucalyptus focus:ring-2 focus:ring-eucalyptus/20 focus:outline-none transition-colors duration-150';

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
    <div className="relative flex min-h-dvh w-full items-center justify-center overflow-hidden bg-dark-pine p-6 font-sans text-forest-ink antialiased md:p-10">
      <img
        src="/clinic-corridor.png"
        alt="Modern sunlit respiratory clinic interior corridor"
        className="absolute inset-0 h-full w-full scale-105 object-cover"
      />
      <div className="absolute inset-0 bg-dark-pine/40 backdrop-blur-md" aria-hidden="true" />

      <button
        type="button"
        onClick={onCycleTheme}
        aria-label={`Theme: ${themeLabel}. Click to switch.`}
        title={`Theme: ${themeLabel}`}
        className="absolute right-4 top-4 z-20 inline-flex h-9 w-9 items-center justify-center rounded-full border border-mint-mist/25 bg-dark-pine/70 text-mint-mist backdrop-blur-md"
      >
        <ThemeIcon className="h-4 w-4" />
      </button>

      <motion.main
        initial={{ opacity: 0, y: 14, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
        className="relative z-10 grid w-full max-w-[960px] grid-cols-1 overflow-hidden rounded-3xl border border-mint-mist/25 shadow-[0_32px_64px_-16px_rgba(5,31,32,0.5)] md:grid-cols-[48fr_52fr]"
      >
        <section className="flex flex-col justify-between gap-10 border-b border-mint-mist/15 bg-dark-pine/75 p-8 backdrop-blur-xl md:border-b-0 md:border-r md:p-10">
          <div className="flex items-center gap-3.5">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-mint-mist/25 bg-eucalyptus/40 text-mint-mist">
              <SukhSaansMark size={24} />
            </div>
            <span className="font-serif text-[30px] leading-none tracking-tight text-mint-mist">
              SukhSaans
            </span>
          </div>

          <div className="my-auto py-4">
            <p className="text-balance font-serif text-[34px] italic leading-tight text-mint-mist md:text-[38px]">
              Private clinical desk for rapid Rx &amp; records.
            </p>
          </div>

          <div className="flex flex-col gap-1.5 rounded-2xl border border-soft-sage/20 bg-deep-evergreen/45 px-5 py-4">
            <p className="text-[14px] font-semibold leading-snug text-mint-mist">
              Dr. Kamal Gera · MD, Respiratory Medicine
            </p>
            <p className="text-[13px] leading-snug text-soft-sage">
              Internal Clinic Portal · NIT-3, Faridabad
            </p>
          </div>
        </section>

        <section className="flex flex-col justify-between gap-7 bg-mint-glass/[0.88] p-8 backdrop-blur-xl md:p-10">
          <div className="flex flex-col gap-6">
            <div className="flex flex-col gap-1.5">
              <h1 className="font-serif text-[36px] leading-tight text-forest-ink">Clinic Desk</h1>
            </div>

            {persistenceIssues.length > 0 && (
              <div
                role="alert"
                className="space-y-1.5 rounded-xl border border-amber-border bg-amber-bg/80 p-3 text-left text-xs text-amber-text"
              >
                <div className="flex items-center gap-1.5 font-semibold">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>Ephemeral Server Storage Warning</span>
                </div>
                <ul className="list-disc space-y-1 pl-5 text-[11px] leading-snug">
                  {persistenceIssues.map((issue, idx) => (
                    <li key={idx}>{issue}</li>
                  ))}
                </ul>
              </div>
            )}

            <div
              role="tablist"
              aria-label="Authentication mode"
              className="grid grid-cols-2 gap-1 rounded-xl border border-soft-sage/30 bg-mint-mist/60 p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'login'}
                onClick={() => switchMode('login')}
                className={`h-10 rounded-lg text-[13px] font-semibold transition-colors duration-150 ${
                  mode === 'login'
                    ? 'bg-crisp-white text-forest-ink shadow-sm'
                    : 'text-eucalyptus hover:text-forest-ink'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'register'}
                onClick={() => switchMode('register')}
                className={`h-10 rounded-lg text-[13px] font-semibold transition-colors duration-150 ${
                  mode === 'register'
                    ? 'bg-crisp-white text-forest-ink shadow-sm'
                    : 'text-eucalyptus hover:text-forest-ink'
                }`}
              >
                Create Account
              </button>
            </div>

            <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4">
              {mode === 'register' && (
                <label className="flex flex-col gap-1.5">
                  <span className="text-[12px] font-semibold uppercase tracking-wider text-eucalyptus">
                    Practitioner Name
                  </span>
                  <input
                    type="text"
                    autoComplete="name"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="e.g. Dr. Kamal Gera"
                    className={INPUT_CLASS}
                  />
                </label>
              )}

              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] font-semibold uppercase tracking-wider text-eucalyptus">
                  Username
                </span>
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
                  placeholder="e.g. dr.kamal"
                  className={INPUT_CLASS}
                />
              </label>

              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] font-semibold uppercase tracking-wider text-eucalyptus">
                  {mode === 'register' ? 'Create Password' : 'Password'}
                </span>
                <div className="relative flex items-center">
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
                    className={`${INPUT_CLASS} pl-4 pr-12`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2 flex h-9 w-9 items-center justify-center rounded-lg text-eucalyptus transition-colors duration-150 hover:bg-mint-mist/60 hover:text-forest-ink"
                  >
                    {showPassword ? <EyeOff className="h-[19px] w-[19px]" /> : <Eye className="h-[19px] w-[19px]" />}
                  </button>
                </div>
              </label>

              {mode === 'register' && (
                <label className="flex flex-col gap-1.5">
                  <span className="text-[12px] font-semibold uppercase tracking-wider text-eucalyptus">
                    Confirm Password
                  </span>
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
                    className={INPUT_CLASS}
                  />
                </label>
              )}

              {mode === 'register' && registrationCodeRequired && (
                <label className="flex flex-col gap-1.5">
                  <span className="inline-flex items-center gap-1 text-[12px] font-semibold uppercase tracking-wider text-eucalyptus">
                    <KeyRound className="h-3 w-3" />
                    Invite Code
                  </span>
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
                    className={INPUT_CLASS}
                  />
                </label>
              )}

              {error && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-amber-border bg-amber-bg/80 px-3 py-2 text-xs font-medium text-amber-text"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={isSubmitting}
                className="mt-2 inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-dark-pine text-[14px] font-semibold text-mint-mist shadow-sm transition-colors duration-150 hover:bg-deep-evergreen focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-eucalyptus focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-70"
              >
                <span>
                  {mode === 'login'
                    ? isSubmitting
                      ? 'Entering Workspace...'
                      : 'Enter Workspace →'
                    : isSubmitting
                    ? 'Creating Account...'
                    : 'Create SukhSaans Account →'}
                </span>
              </button>
            </form>
          </div>
        </section>
      </motion.main>
    </div>
  );
}
