import type { Metadata } from 'next';
import './globals.css';
import { Providers } from '@/components/providers';
import { SiteBanner } from '@/components/site-banner';
import { SiteFooter } from '@/components/site-footer';
import { newOrdersEnabled, ordersPausedMessage } from '@/lib/order-availability';

export const metadata: Metadata = {
  metadataBase: new URL('https://0x1.club'),
  title: 'Prediction Club',
  description: 'Trade predictions together on Polymarket',
  openGraph: {
    title: 'Prediction Club',
    description: 'Trade predictions together on Polymarket',
    images: [
      {
        url: '/og.png',
        width: 1200,
        height: 630,
        alt: 'Prediction Club preview',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Prediction Club',
    description: 'Trade predictions together on Polymarket',
    images: ['/og.png'],
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen [container-type:inline-size]">
        {!newOrdersEnabled && <SiteBanner id="orders-paused">{ordersPausedMessage}</SiteBanner>}
        <Providers>
          <div className="mx-auto max-w-[1152px] px-2 py-3 has-[.home-page]:pt-0 sm:p-6">
            <div className="page-frame">{children}</div>
            <SiteFooter />
          </div>
        </Providers>
      </body>
    </html>
  );
}
