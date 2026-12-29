import type { Metadata } from 'next';
import { Header } from '@/components/header';
import { AdminOverviewView } from '@/components/admin/overview';

export const metadata: Metadata = {
  title: 'System overview · Prediction Club',
  robots: { index: false, follow: false },
};

export default function AdminPage() {
  return (
    <>
      <Header />
      <main className="container py-5 sm:py-7">
        <AdminOverviewView />
      </main>
    </>
  );
}
