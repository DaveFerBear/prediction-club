'use client';

import { Suspense, useRef } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { formatUsdAmount } from '@prediction-club/shared';
import { Button } from '@prediction-club/ui';
import { ProfileDropdownMenu } from './menus/profile-dropdown-menu';
import { Logo } from './logo';
import { useApi, useUserBalance } from '@/hooks';
import { newOrdersEnabled, ordersPausedMessage } from '@/lib/order-availability';
import { signInHref } from '@/lib/sign-in';

function SignInLink({ pathname }: { pathname: string }) {
  const query = useSearchParams().toString();
  return (
    <Button size="sm" asChild>
      <Link href={signInHref(query ? pathname + '?' + query : pathname)}>Sign in</Link>
    </Button>
  );
}

export function Header({ variant = 'default' }: { variant?: 'default' | 'ghost' }) {
  const logoRef = useRef<SVGSVGElement | null>(null);
  const pathname = usePathname();
  const { isAuthenticated } = useApi();
  const { balance, isLoading, error } = useUserBalance();

  const handleLogoEnter = () => {
    logoRef.current?.classList.add('logo-spin-anim');
  };

  const handleLogoAnimationEnd = () => {
    logoRef.current?.classList.remove('logo-spin-anim');
  };

  const headerClass =
    variant === 'ghost' ? 'border-b border-transparent bg-transparent' : 'border-b bg-background';

  return (
    <header className={headerClass}>
      <div className="container flex h-16 items-center justify-between">
        <Link
          href="/"
          aria-label="Prediction Club"
          className="group flex items-center gap-2 text-xl font-bold"
        >
          <span onMouseEnter={handleLogoEnter} className="inline-flex">
            <Logo
              size={24}
              className="logo-spin"
              ref={logoRef}
              onAnimationEnd={handleLogoAnimationEnd}
            />
          </span>
          <span className="hidden min-[420px]:inline">Prediction Club</span>
        </Link>
        <nav className="flex items-center gap-2">
          {isAuthenticated ? (
            <>
              <Link
                href="/profile"
                className="flex flex-col rounded-md border border-input px-2 py-1 text-right sm:flex-row sm:items-center sm:gap-2"
              >
                <span className="text-xs text-muted-foreground">Balance</span>
                <span className="text-sm font-semibold tabular-nums">
                  {isLoading || error ? '—' : '$' + formatUsdAmount(balance)}
                </span>
              </Link>
              <ProfileDropdownMenu />
            </>
          ) : (
            <>
              {pathname !== '/' && (
                <Button size="sm" variant="ghost" asChild>
                  <Link href="/clubs">Explore clubs</Link>
                </Button>
              )}
              {pathname !== '/sign-in' && (
                <Suspense
                  fallback={
                    <Button size="sm" disabled>
                      Sign in
                    </Button>
                  }
                >
                  <SignInLink pathname={pathname} />
                </Suspense>
              )}
            </>
          )}
        </nav>
      </div>
      {!newOrdersEnabled && (
        <div
          id="orders-paused"
          role="status"
          className="border-t border-amber-200 bg-amber-50 py-2 text-sm text-amber-900"
        >
          <div className="container">{ordersPausedMessage}</div>
        </div>
      )}
    </header>
  );
}
