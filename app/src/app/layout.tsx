import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { HydrationGate } from "@/components/site/HydrationGate";
import { getCopy, resolveLocale } from "@/lib/listings/copy";
import { LOCALE_HEADER } from "@/lib/site/locale";
import "./globals.css";

const copy = getCopy("vi");

export const metadata: Metadata = {
  title: copy.common.brand,
  description: copy.intake.landing.hero_subtitle,
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#ffffff",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const locale = resolveLocale((await headers()).get(LOCALE_HEADER));
  return (
    <html lang={locale}>
      <body className="min-h-dvh bg-paper text-ink antialiased">
        <HydrationGate>{children}</HydrationGate>
      </body>
    </html>
  );
}
