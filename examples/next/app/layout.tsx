import type { ReactNode } from 'react'

import './globals.css'

export const metadata = {
  title: 'Blaze Cache × Next.js',
  description:
    'Server→client snapshot bridge, hydration gate and withBlazeFetch in an App Router app',
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
