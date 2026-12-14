import type { Metadata } from "next";
import "@fontsource/poppins/400.css";
import "@fontsource/poppins/500.css";
import "@fontsource/poppins/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "./globals.css";
import "./tour.css";
import "./help.css";
import { SPRITE } from "@/components/sprite";

export const metadata: Metadata = {
  title: "Adcuesta Audio",
  icons: { icon: { url: "/img/favicon.svg", type: "image/svg+xml" } },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>
        <svg
          width="0"
          height="0"
          style={{ position: "absolute" }}
          aria-hidden="true"
          dangerouslySetInnerHTML={{ __html: SPRITE }}
        />
        {children}
      </body>
    </html>
  );
}
