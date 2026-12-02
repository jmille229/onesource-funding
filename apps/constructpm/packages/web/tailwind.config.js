/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        // Primary: One Source navy (buttons, selected states, focus). Links are
        // One Source blue, so they read as links against navy text. Green is for
        // money coming in (funding), nothing else.
        brand: { 50:'#eef3f9',100:'#dce6f2',200:'#b9cde4',300:'#8eabcf',500:'#2f5d8f',600:'#193557',700:'#10243c',900:'#0b1a2c' },
        link:  { DEFAULT:'#1d63c9', hover:'#174f9f' },
        // One Source Funding (apply.os-funding.com and the funding-only portal),
        // matching the marketing site: navy primary, green accent.
        os: { navy:'#193557', 'navy-dark':'#10243c', green:'#2d9f6a', 'green-dark':'#23825a', mist:'#f3f6f9' },
        slate: { 50:'#f8fafc',100:'#f1f5f9',200:'#e2e8f0',300:'#cbd5e1',400:'#94a3b8',500:'#64748b',600:'#475569',700:'#334155',800:'#1e293b',900:'#0f172a' },
      },
      fontFamily: { sans: ['Inter', 'system-ui', 'sans-serif'] },
    },
  },
  plugins: [],
};
