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
    <Button size="sm" variant="ghost" asChild className="px-2 text-brand">
      <Link href={signInHref(query ? pathname + '?' + query : pathname)}>Sign in</Link>
    </Button>
  );
}

export function Header() {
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

  return (
    <header className="border-b">
      <div className="container flex min-h-[50px] items-center justify-between gap-2 py-1 sm:min-h-[60px]">
        <Link
          href="/"
          aria-label="Prediction Club"
          className="flex shrink-0 items-center gap-2 font-[650] tracking-[-0.03em] sm:text-base"
        >
          <span onMouseEnter={handleLogoEnter} className="inline-flex">
            <Logo
              size={18}
              className="logo-spin"
              ref={logoRef}
              onAnimationEnd={handleLogoAnimationEnd}
            />
          </span>
          <span className="hidden min-[320px]:inline">Prediction Club</span>
        </Link>
        <nav className="flex min-w-0 items-center gap-1 sm:gap-2">
          {isAuthenticated ? (
            <>
              <Link
                href="/profile"
                className="flex min-w-0 flex-col rounded-md bg-muted px-2 py-1 text-right hover:bg-brand-soft sm:flex-row sm:items-center sm:gap-2"
              >
                <span className="text-xs text-muted-foreground">Balance</span>
                <span className="max-w-full truncate text-sm font-semibold tabular-nums">
                  {isLoading || error ? '—' : '$' + formatUsdAmount(balance)}
                </span>
              </Link>
              <ProfileDropdownMenu />
            </>
          ) : (
            <>
              {pathname !== '/' && pathname !== '/clubs' && (
                <Button size="sm" variant="ghost" asChild className="px-1.5 sm:px-3">
                  <Link href="/clubs" aria-label="Explore clubs">
                    Explore<span className="hidden sm:inline">&nbsp;clubs</span>
                  </Link>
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
          className="border-t bg-peach-soft/50 py-2 text-xs text-peach"
        >
          <div className="container">{ordersPausedMessage}</div>
        </div>
      )}
    </header>
  );
}
