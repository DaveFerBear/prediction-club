import type { Metadata } from 'next';
import './globals.css';
import { Providers } from '@/components/providers';
import { SiteFooter } from '@/components/site-footer';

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
      <body className="mx-auto max-w-[1152px] px-2 py-3 sm:p-6">
        <Providers>
          <div className="overflow-clip rounded-xl border bg-background shadow-paper">
            {children}
          </div>
          <SiteFooter />
        </Providers>
      </body>
    </html>
  );
}
