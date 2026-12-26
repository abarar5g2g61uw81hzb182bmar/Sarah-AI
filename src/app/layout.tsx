import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Sarah AI",
  description: "Your personal AI coding agent",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="antialiased">{children}</body>
    </html>
  );
}
