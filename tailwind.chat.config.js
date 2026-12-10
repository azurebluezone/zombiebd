"use strict";

/**
 * tailwind.chat.config.js — local build config for public/chat.html.
 *
 * The production page links public/assets/tailwind.chat.css compiled from this
 * config. Keeping the theme here (instead of a CDN runtime config) is what
 * removes cdn.tailwindcss.com from the served HTML.
 *
 * Build: npm run css:build
 */
module.exports = {
  content: ["./public/chat.html"],
  darkMode: "class",
  theme: {
    extend: {
      fontFamily: {
        sans: ["Inter", "-apple-system", "BlinkMacSystemFont", "sans-serif"],
        mono: ["JetBrains Mono", "monospace"],
      },
      colors: {
        sidebarLight: "#fbfbfb",
        sidebarDark: "#121214",
        borderSubtleLight: "#ebebeb",
        borderSubtleDark: "#27272a",
        borderMutedLight: "#e5e5e7",
        borderMutedDark: "#3f3f46",
        cardDark: "#18181b",
        userBubbleLight: "#f3f4f6",
        userBubbleDark: "#27272a",
        hoverBgLight: "#f4f4f5",
        hoverBgDark: "#222225",
      },
    },
  },
  plugins: [
    require("@tailwindcss/forms"),
    require("@tailwindcss/container-queries"),
  ],
};
