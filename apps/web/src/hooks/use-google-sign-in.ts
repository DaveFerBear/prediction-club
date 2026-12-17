import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useApi } from './use-api';
import { useAppSession } from './use-app-session';

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize: (options: Record<string, unknown>) => void;
          renderButton: (element: HTMLElement, options: Record<string, unknown>) => void;
        };
      };
    };
  }
}

const clientId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID;

type State = { tag: 'loading' | 'unavailable' | 'signingIn' } | { tag: 'ready'; error?: string };

export function useGoogleSignIn(next: string) {
  const router = useRouter();
  const { fetch } = useApi();
  const { refreshSession } = useAppSession();
  const buttonRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<State>({ tag: clientId ? 'loading' : 'unavailable' });
  const unavailable = () => setState({ tag: 'unavailable' });

  // Next calls onReady for a fresh script and for each cached remount.
  function onReady() {
    const element = buttonRef.current;
    if (!element) return;
    const google = window.google?.accounts?.id;
    if (!google || !clientId) return unavailable();
    let submitting = false;
    try {
      google.initialize({
        client_id: clientId,
        ux_mode: 'popup',
        auto_select: false,
        callback: async ({ credential }: { credential?: string }) => {
          if (buttonRef.current !== element || submitting) return;
          if (!credential)
            return setState({ tag: 'ready', error: 'Google did not return a credential.' });
          submitting = true;
          setState({ tag: 'signingIn' });
          try {
            await fetch('/api/auth/turnkey/login', {
              method: 'POST',
              body: JSON.stringify({ oidcToken: credential, providerName: 'Google' }),
            });
            const session = await refreshSession();
            if (!session?.data?.authenticated)
              throw new Error('Could not verify your session. Please try again.');
            router.replace(next);
          } catch (error) {
            submitting = false;
            setState({
              tag: 'ready',
              error: error instanceof Error ? error.message : 'Could not sign in.',
            });
          }
        },
      });
      element.replaceChildren();
      google.renderButton(element, {
        type: 'standard',
        text: 'continue_with',
        size: 'large',
        shape: 'pill',
        width: 260,
      });
      setState({ tag: 'ready' });
    } catch {
      unavailable();
    }
  }

  return { state, buttonRef, onReady, onError: unavailable };
}
