import type { Config } from "tailwindcss";
import tailwindcssAnimate from "tailwindcss-animate";

export default {
	darkMode: ["class"],
	content: ["./index.html", "./src/**/*.{ts,tsx}"],
	theme: {
		extend: {
			fontFamily: {
				sans: ['Inter', 'system-ui', 'sans-serif'],
				mono: ['ui-monospace', 'Cascadia Mono', 'SFMono-Regular', 'Consolas', 'monospace'],
			},
			colors: {
				border: 'hsl(var(--border))',
				key: 'hsl(var(--key))',
				chart: 'hsl(var(--chart))',
				warning: 'hsl(var(--warning))',
				positive: 'hsl(var(--positive))',
				input: 'hsl(var(--input))',
				ring: 'hsl(var(--ring))',
				background: 'hsl(var(--background))',
				foreground: 'hsl(var(--foreground))',
				primary: {
					DEFAULT: 'hsl(var(--primary))',
					foreground: 'hsl(var(--primary-foreground))'
				},
				secondary: {
					DEFAULT: 'hsl(var(--secondary))',
					foreground: 'hsl(var(--secondary-foreground))'
				},
				destructive: {
					DEFAULT: 'hsl(var(--destructive))',
					foreground: 'hsl(var(--destructive-foreground))'
				},
				muted: {
					DEFAULT: 'hsl(var(--muted))',
					foreground: 'hsl(var(--muted-foreground))'
				},
				accent: {
					DEFAULT: 'hsl(var(--accent))',
					foreground: 'hsl(var(--accent-foreground))'
				},
				popover: {
					DEFAULT: 'hsl(var(--popover))',
					foreground: 'hsl(var(--popover-foreground))'
				},
				card: {
					DEFAULT: 'hsl(var(--card))',
					foreground: 'hsl(var(--card-foreground))'
				},
				sidebar: {
					DEFAULT: 'hsl(var(--sidebar-background))',
					foreground: 'hsl(var(--sidebar-foreground))',
					primary: 'hsl(var(--sidebar-primary))',
					'primary-foreground': 'hsl(var(--sidebar-primary-foreground))',
					accent: 'hsl(var(--sidebar-accent))',
					'accent-foreground': 'hsl(var(--sidebar-accent-foreground))',
					border: 'hsl(var(--sidebar-border))',
					ring: 'hsl(var(--sidebar-ring))'
				}
			},
			borderRadius: {
				lg: 'var(--radius)',
				md: 'calc(var(--radius) - 2px)',
				sm: 'calc(var(--radius) - 4px)'
			},
			keyframes: {
				'fade-in': {
					'0%': { opacity: '0' },
					'100%': { opacity: '1' }
				},
				'fade-out': {
					'0%': { opacity: '1' },
					'100%': { opacity: '0' }
				},
				'slide-in': {
					'0%': { transform: 'translateX(-100%)' },
					'100%': { transform: 'translateX(0)' }
				},
				'slide-out': {
					'0%': { transform: 'translateX(0)' },
					'100%': { transform: 'translateX(-100%)' }
				},
				'scale-in': {
					'0%': { transform: 'scale(0.95)', opacity: '0' },
					'100%': { transform: 'scale(1)', opacity: '1' }
				},
				'scale-out': {
					'0%': { transform: 'scale(1)', opacity: '1' },
					'100%': { transform: 'scale(0.95)', opacity: '0' }
				},
				'wave': {
					'0%': { transform: 'translateY(0%)' },
					'50%': { transform: 'translateY(-5%)' },
					'100%': { transform: 'translateY(0%)' }
				},
				// Ask Star at work: a light passing over the words, and a light
				// running round the asterisk, each arm reaching out as it lights.
				'shimmer': {
					'0%': { backgroundPosition: '100% 0' },
					'100%': { backgroundPosition: '-100% 0' }
				},
				'star-arm': {
					'0%': { transform: 'scaleY(1)', opacity: '1' },
					'60%, 100%': { transform: 'scaleY(0.84)', opacity: '0.38' }
				},
				'scan': {
					'0%': { transform: 'translateX(-100%)' },
					'100%': { transform: 'translateX(250%)' }
				},
				// A chart in an answer, drawn from its first point on.
				'draw': {
					'0%': { clipPath: 'inset(-8px 100% -8px 0)' },
					'100%': { clipPath: 'inset(-8px -8px -8px 0)' }
				}
			},
			animation: {
				'fade-in': 'fade-in 0.15s ease-out',
				'fade-out': 'fade-out 0.15s ease-out',
				'slide-in': 'slide-in 0.15s ease-out',
				'slide-out': 'slide-out 0.15s ease-out',
				'scale-in': 'scale-in 0.15s ease-out',
				'scale-out': 'scale-out 0.15s ease-out',
				'wave': 'wave 2s ease-in-out infinite',
				'shimmer': 'shimmer 2.2s linear infinite',
				'star-arm': 'star-arm 1.2s linear infinite',
				'scan': 'scan 1.4s ease-in-out infinite',
				'draw': 'draw 0.7s cubic-bezier(0.2, 0.7, 0.2, 1) both'
			}
		}
	},
	plugins: [tailwindcssAnimate],
} satisfies Config;
