import { useEffect, useId, useRef, useState, type ReactElement, type SyntheticEvent } from 'react';
import { ROLE_SELECT_OPTIONS } from '../../../shared/types/domain/tutorial-variants';

interface ProfileSetupProps {
  onComplete: (name: string, role?: string) => void;
}

export function ProfileSetup({ onComplete }: ProfileSetupProps): ReactElement {
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const roleSelectId = useId();

  // Auto-focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  function handleSubmit(e: SyntheticEvent): void {
    e.preventDefault();
    if (name.trim() !== '') {
      if (role !== '') {
        onComplete(name, role);
      } else {
        onComplete(name);
      }
    }
  }

  return (
    <div className="flex h-screen w-screen items-center justify-center bg-stage-bg">
      <form
        onSubmit={handleSubmit}
        className="flex w-full max-w-md flex-col gap-6 rounded-2xl bg-surface-muted/80 p-10"
      >
        <h1 className="text-center text-display text-text-on-dark">What should I call you?</h1>
        <input
          ref={inputRef}
          type="text"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
          placeholder="Your name"
          className="w-full rounded-lg border border-text-muted-on-dark bg-stage-bg px-4 py-3 text-body text-text-on-dark outline-none focus:border-primary"
        />
        <div className="flex flex-col gap-2">
          <label htmlFor={roleSelectId} className="text-caption text-text-muted-on-dark">
            Your role (optional)
          </label>
          <select
            id={roleSelectId}
            aria-label="Your role (optional)"
            value={role}
            onChange={(e) => {
              setRole(e.target.value);
            }}
            className="w-full rounded-lg border border-text-muted-on-dark bg-stage-bg px-4 py-3 text-body text-text-on-dark outline-none focus:border-primary"
          >
            <option value="">Skip for now</option>
            {ROLE_SELECT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <button
          type="submit"
          disabled={name.trim() === ''}
          className="w-full rounded-lg bg-primary py-3 text-body font-semibold text-white transition-colors hover:bg-primary-dark disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Continue
        </button>
      </form>
    </div>
  );
}
