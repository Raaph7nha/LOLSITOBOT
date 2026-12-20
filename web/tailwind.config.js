/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Paleta Runaterra/Clash: abismo oscuro, oro hextech y cian Arcano.
        rift: {
          950: '#090D16',
          900: '#0B1120',
          850: '#0F1830',
          800: '#13203F',
          700: '#1A2C55',
        },
        gold: {
          DEFAULT: '#C8AA6E',
          light: '#F0D9A0',
          dark: '#785A28',
          deep: '#4A3818',
        },
        hextech: {
          DEFAULT: '#0AC8B9',
          bright: '#4FE3D6',
          dim: '#0A8F84',
        },
        parchment: {
          DEFAULT: '#F0E6D2',
          dim: '#BFB394',
        },
        mist: '#8A94A6',
      },
      fontFamily: {
        display: ['Cinzel', 'Trajan Pro', 'Georgia', 'serif'],
        body: ['"Be Vietnam Pro"', 'Inter', 'system-ui', 'sans-serif'],
      },
      boxShadow: {
        hextech: '0 0 18px rgba(10, 200, 185, 0.25)',
        goldglow: '0 0 22px rgba(200, 170, 110, 0.18)',
      },
      keyframes: {
        'fade-up': {
          '0%': { opacity: '0', transform: 'translateY(8px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        'glow-pulse': {
          '0%, 100%': { boxShadow: '0 0 12px rgba(200, 170, 110, 0.15)' },
          '50%': { boxShadow: '0 0 28px rgba(200, 170, 110, 0.4)' },
        },
      },
      animation: {
        'fade-up': 'fade-up 0.35s ease-out both',
        'glow-pulse': 'glow-pulse 2.6s ease-in-out infinite',
      },
    },
  },
  plugins: [],
};