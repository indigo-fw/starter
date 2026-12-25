'use client';

import { type ComponentProps, useState } from 'react';

import { Eye, EyeOff, Lock } from 'lucide-react';

import { useBlankTranslations } from '@/lib/translations';

import './auth.css';

export function PasswordInput(props: Omit<ComponentProps<'input'>, 'type'>) {
  const __ = useBlankTranslations();
  const [shown, setShown] = useState(false);
  const Icon = shown ? EyeOff : Eye;
  return (
    <div className="relative">
      <Lock
        aria-hidden
        className="absolute top-3 left-3 size-4 text-(--text-muted)"
      />
      <input
        {...props}
        type={shown ? 'text' : 'password'}
        className="auth-input px-9"
      />
      <button
        type="button"
        onClick={() => setShown((value) => !value)}
        aria-label={shown ? __('Hide password') : __('Show password')}
        className="absolute top-3 right-3 cursor-pointer text-(--text-muted)"
      >
        <Icon className="size-4" />
      </button>
    </div>
  );
}
