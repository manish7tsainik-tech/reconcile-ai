'use client';

import { useState } from 'react';
import Sidebar from './Sidebar';
import TopBar from './TopBar';
import { CurrencyProvider } from '@/components/providers/CurrencyProvider';

interface DashboardLayoutProps {
  children: React.ReactNode;
}

export default function DashboardLayout({ children }: DashboardLayoutProps) {
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <CurrencyProvider>
      <div className="flex h-screen bg-gray-50">
        <Sidebar mobileOpen={mobileOpen} onMobileClose={() => setMobileOpen(false)} />

        <div className="flex-1 flex flex-col md:ml-64 transition-all duration-300">
          <TopBar onMenuToggle={() => setMobileOpen((prev) => !prev)} />

          <main className="flex-1 overflow-y-auto p-6">
            {children}
          </main>
        </div>
      </div>
    </CurrencyProvider>
  );
}
