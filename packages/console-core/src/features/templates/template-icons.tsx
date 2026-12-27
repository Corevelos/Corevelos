import { Boxes, Camera, Layers, Sparkles, SquareTerminal } from 'lucide-react'
import { useId } from 'react'

import { BrandMark } from '../../components/brand-mark'
import type { TemplateIconId } from '../../lib/template-icons'
import { cn } from '../../lib/utils'

/**
 * Lightweight, SVGO-optimized inline SVG icon pack for `/templates` (apps and machine images).
 *
 * Why inline vector SVG:
 * - Zero extra HTTP requests, 100% air-gap / self-hosted safe, and lazily code-split
 *   with the `/templates` route chunk (~10 KB Brotli for all 23 marks combined).
 * - Resolution-independent on HiDPI displays and automatically theme-aware in both dark
 *   and light color schemes without CSS filter hacks.
 * - Uses React `useId()` for every SVG gradient so repeated icons never collide on IDs.
 *
 * Permissive upstream vector sources (all Apache-2.0, MIT, or CC0-1.0):
 * - Grafana, Chromium: homarr-labs/dashboard-icons (Apache-2.0)
 * - OpenClaw, n8n, LangChain, OpenAI, Codex, Claude, OpenHands, Hermes/Nous, OpenCode, Cursor:
 *   lobehub/lobe-icons (MIT)
 * - 9Router: derived from decolua/9router favicon geometry (MIT)
 * - Docker, Python, Node.js: devicons/devicon (MIT)
 * - Linux Tux: icons8/flat-color-icons (MIT)
 * - Pi Agent: pi.dev / badlogic/pi-mono (MIT)
 * - SWE-bench / mini-swe-agent: SWE-agent/mini-swe-agent (MIT)
 * - Open Container Initiative (Hosted Builder), K3s, Ubuntu: simple-icons (CC0-1.0)
 * - Base: shared `BrandMark` (`/corevelos-logo.png`, Apache-2.0)
 */

interface IconProps {
  className?: string
}

function GrafanaIcon({ className }: IconProps) {
  const id = useId()
  return (
    <svg viewBox="0 0 512 512" aria-hidden="true" focusable="false" className={className}>
      <defs>
        <linearGradient
          id={id}
          x1="256"
          x2="256"
          y1="360"
          y2="5"
          gradientTransform="matrix(1 0 0 -1 0 513)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#f05a28" />
          <stop offset="1" stopColor="#fbca0a" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${id})`}
        d="M491 226a191 191 0 0 0-19-65 195 195 0 0 0-38-52c8-29-8-54-8-54-28-1-45 9-52 14l-3-2-15-5-31-7-2-1c-12-38-47-54-47-54-38 24-46 59-46 59v2l-6 1-9 3-9 4-33 18h-1c-54-20-101 4-101 4-4 57 21 92 26 99l-3 11q-6 19-9 39l-1 6c-49 24-63 74-63 74 41 47 89 50 89 50q9 17 21 31l10 12c-15 43 2 78 2 78 46 2 76-20 82-25l14 4q22 6 43 7h18c22 31 59 35 59 35 27-28 29-57 29-63v-2a164 164 0 0 0 44-46l2-3c31 1 52-19 52-19-5-32-23-47-27-50v-1h-1v-6l1-10v-8l-1-3v-8l-1-2-2-11q-4-21-15-38a130 130 0 0 0-113-63h-9l-10 1a101 101 0 0 0-82 92v15l3 14a78 78 0 0 0 30 42 75 75 0 0 0 42 13h8l2-1h2l2-1 5-1 8-3 7-5 2-1a5 5 0 0 0-6-9l-2 1-12 4-4 1h-9l-2-1a58 58 0 0 1-30-14 53 53 0 0 1-17-41v-10a68 68 0 0 1 38-49 65 65 0 0 1 22-6h11l12 2a85 85 0 0 1 57 44 80 80 0 0 1 9 30v13l-1 7-1 7-2 7a111 111 0 0 1-17 37 109 109 0 0 1-83 44h-15a145 145 0 0 1-101-54 144 144 0 0 1-31-80v-14a178 178 0 0 1 57-124l28-17 3-1 3-1 12-5 3-1 3-1 7-1 3-1 3-1h5l1-1h4l3-1h9l4-1h6l37 3a171 171 0 0 1 79 38l2 1 2 2 4 3 3 4 4 3a171 171 0 0 1 30 42v2l1 2 2 3 1 3 2 4 4 12q4 9 5 16 2 3 5 3 3-1 3-4z"
      />
    </svg>
  )
}

function OpenClawIcon({ className }: IconProps) {
  const baseId = useId()
  const g0 = `${baseId}-a`
  const g1 = `${baseId}-b`
  const g2 = `${baseId}-c`
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" className={className}>
      <defs>
        <linearGradient id={g0} x1="-.66" x2="27.02" y1=".46" y2="22.86" gradientUnits="userSpaceOnUse">
          <stop stopColor="#ff4d4d" />
          <stop offset="1" stopColor="#991b1b" />
        </linearGradient>
        <linearGradient id={g1} x1="0" x2="4.31" y1="9.67" y2="14.95" gradientUnits="userSpaceOnUse">
          <stop stopColor="#ff4d4d" />
          <stop offset="1" stopColor="#991b1b" />
        </linearGradient>
        <linearGradient id={g2} x1="19.39" x2="24.4" y1="9.95" y2="14.46" gradientUnits="userSpaceOnUse">
          <stop stopColor="#ff4d4d" />
          <stop offset="1" stopColor="#991b1b" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${g0})`}
        d="M12 2.57c-6.33 0-9.5 5.27-9.5 9.5 0 4.21 3.17 8.43 6.34 9.49v2.1h2.1v-2.1s1.06.42 2.12 0v2.1h2.1v-2.1c3.17-1.06 6.33-5.28 6.33-9.5s-3.16-9.5-9.49-9.5"
      />
      <path fill={`url(#${g1})`} d="M3.56 9.95C.4 8.9-.66 11.01.4 13.12s3.16 1.05 4.22-1.06c.63-1.47 0-2.1-1.06-2.1" />
      <path fill={`url(#${g2})`} d="M20.44 9.95c3.16-1.05 4.22 1.06 3.16 3.17s-3.16 1.05-4.22-1.06c-.63-1.47 0-2.1 1.06-2.1" />
      <path
        fill="#ff4d4d"
        d="M5.5 1.88c.48-.29 1.04-.24 1.62.03Q8 2.33 9.06 3.4a.32.32 0 0 1-.45.45 7 7 0 0 0-1.75-1.36c-.48-.23-.8-.2-1.03-.07a.32.32 0 0 1-.32-.55m11.38.03c.58-.27 1.14-.32 1.61-.03a.32.32 0 0 1-.32.54c-.23-.14-.55-.16-1.03.07q-.71.32-1.75 1.36a.32.32 0 1 1-.45-.45 7 7 0 0 1 1.94-1.49"
      />
      <path
        fill="#050810"
        d="M8.84 9.1a1.27 1.27 0 1 0 0-2.52 1.27 1.27 0 0 0 0 2.53m6.32 0a1.27 1.27 0 1 0 0-2.52 1.27 1.27 0 0 0 0 2.53"
      />
      <path
        fill="#00e5cc"
        d="M9.05 8.16a.53.53 0 1 0 0-1.06.53.53 0 0 0 0 1.06m6.33 0a.53.53 0 1 0 0-1.05.53.53 0 0 0 0 1.05"
      />
    </svg>
  )
}

function NineRouterIcon({ className }: IconProps) {
  const id = useId()
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" focusable="false" className={className}>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#e56a4a" />
          <stop offset="1" stopColor="#c24a2f" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="7" fill={`url(#${id})`} />
      <path
        fill="#fff"
        fillRule="evenodd"
        d="M16 7.5a5.5 5.5 0 0 0-5.5 5.5c0 2.9 2.15 5.1 4.95 5.1 1.15 0 2.18-.38 2.95-1.02l-3.05 5.65a1.5 1.5 0 1 0 2.64 1.42l3.82-7.08A6.3 6.3 0 0 0 21.5 13 5.5 5.5 0 0 0 16 7.5m0 3a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5"
      />
    </svg>
  )
}

function N8nIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" className={className}>
      <path
        fill="#ea4b71"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M24 8.4c0 1.33-1.1 2.4-2.46 2.4A2.45 2.45 0 0 1 19.15 9h-3.43c-.6 0-1.12.42-1.22 1l-.1.6a2.4 2.4 0 0 1-.8 1.4q.63.54.8 1.4l.1.6a1.2 1.2 0 0 0 1.22 1h.97a2.45 2.45 0 0 1 2.39-1.8c1.36 0 2.46 1.08 2.46 2.4s-1.1 2.4-2.46 2.4a2.45 2.45 0 0 1-2.39-1.8h-.97c-1.2 0-2.23-.85-2.43-2l-.1-.6a1.2 1.2 0 0 0-1.21-1h-1.01c-.3.98-1.25 1.7-2.36 1.7a2.45 2.45 0 0 1-2.35-1.7H4.82a2.5 2.5 0 0 1-2.36 1.7C1.1 14.3 0 13.22 0 11.9s1.1-2.4 2.46-2.4c1.19 0 2.17.82 2.41 1.9h1.34a2.45 2.45 0 0 1 2.4-1.9c1.19 0 2.18.82 2.41 1.9h.96c.6 0 1.11-.42 1.2-1l.11-.6c.2-1.15 1.23-2 2.43-2h3.43A2.45 2.45 0 0 1 21.54 6 2.43 2.43 0 0 1 24 8.4m-1.23 0c0 .66-.55 1.2-1.23 1.2s-1.23-.54-1.23-1.2.55-1.2 1.23-1.2 1.23.54 1.23 1.2m-20.3 4.7c.67 0 1.22-.54 1.22-1.2s-.55-1.2-1.23-1.2-1.23.54-1.23 1.2.55 1.2 1.23 1.2zm6.14 0c.68 0 1.23-.54 1.23-1.2s-.55-1.2-1.23-1.2-1.23.54-1.23 1.2.55 1.2 1.23 1.2m10.47 3.7c.68 0 1.23-.54 1.23-1.2s-.55-1.2-1.23-1.2-1.23.54-1.23 1.2.55 1.2 1.23 1.2"
      />
    </svg>
  )
}

function BaseBrandIcon({ className }: IconProps) {
  return <BrandMark id="template-base" className={cn('scale-105', className)} />
}

function DockerIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 128 128" aria-hidden="true" focusable="false" className={className}>
      <path
        fill="#019bc6"
        d="M124.8 52.1c-4.3-2.5-10-2.8-14.8-1.4-.6-5.2-4-9.7-8-12.9l-1.6-1.3-1.4 1.6c-2.7 3.1-3.5 8.3-3.1 12.3q.4 4.5 3 8.3c-1.4.8-2.9 1.9-4.3 2.4-2.8 1-5.9 2-8.9 2H79V49H66V24H51v12H26v13H13v14H1.8l-.2 1.5q-.9 9.6 3 18.5l1.1 2.2.1.2c7.9 13.4 21.7 19 36.8 19 29.2 0 53.3-13.1 64.3-40.6 7.4.4 15-1.8 18.6-8.9l.9-1.8zM28 39h10v11H28zm13.1 44.2c0 1.7-1.4 3.1-3.1 3.1a3 3 0 0 1-3.1-3.1c0-1.7 1.4-3.1 3.1-3.1 1.7.1 3.1 1.4 3.1 3.1M28 52h10v11H28zm-13 0h11v11H15zm27.7 50.2a40 40 0 0 1-31.3-12.4l5.9.2 4.7-.1a46 46 0 0 0 10.1-1.5 27 27 0 0 0 14 13.8zM51 63H40V52h11zm0-13H40V39h11zm13 13H53V52h11zm0-13H53V39h11zm0-13H53V26h11zm13 26H66V52h11zM38.8 81.2 38 81c-1.2 0-2.2 1-2.2 2.2s1 2.2 2.2 2.2 2.2-1 2.2-2.2l-.2-.8q-.2.5-.8.5a1 1 0 0 1-.9-.9q.2-.6.5-.8"
      />
    </svg>
  )
}

function HostedBuilderIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      className={cn('text-brand-300 [[data-theme=light]_&]:text-brand-700', className)}
    >
      <path d="M0 0v24h24V0zm20.55 20.43H3.45V3.57h17.1zm-5.16-9.98h3.44v8.26h-3.44zm0-5.16h3.44v3.44h-3.44zM8.6 15.27V8.73h5.08V5.3H5.16v13.42h8.52v-3.44Z" />
    </svg>
  )
}

function ChromiumIcon({ className }: IconProps) {
  const baseId = useId()
  const gA = `${baseId}-a`
  const gB = `${baseId}-b`
  const gC = `${baseId}-c`
  const gD = `${baseId}-d`
  return (
    <svg viewBox="0 0 512 512" aria-hidden="true" focusable="false" className={className}>
      <defs>
        <linearGradient
          id={gA}
          x1="66"
          x2="65"
          y1="583"
          y2="481"
          gradientTransform="matrix(3.7794 0 0 -3.7794 136 2329)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#afccfb" />
          <stop offset="1" stopColor="#8bb5f8" />
        </linearGradient>
        <linearGradient
          id={gB}
          x1="-48"
          x2="-48"
          y1="653"
          y2="652"
          gradientTransform="matrix(231.6257 0 0 -231.6247 11410 151274)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#1972e7" />
          <stop offset="1" stopColor="#1969d5" />
        </linearGradient>
        <linearGradient
          id={gC}
          x1="-48"
          x2="-46"
          y1="653"
          y2="652"
          gradientTransform="rotate(240 -31106 64680) scale(-189.8637 189.864)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#659cf6" />
          <stop offset="1" stopColor="#4285f4" />
        </linearGradient>
        <linearGradient
          id={gD}
          x1="32"
          x2="32"
          y1="576"
          y2="521"
          gradientTransform="matrix(3.7794 0 0 -3.7794 136 2329)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#3680f0" />
          <stop offset="1" stopColor="#2678ec" />
        </linearGradient>
      </defs>
      <path fill={`url(#${gA})`} d="m256 256 111 64-111 192a256 256 0 0 0 222-384H256z" />
      <path fill={`url(#${gB})`} d="M256 0C161 0 79 52 34 128l111 192 111-64V128h222A256 256 0 0 0 256 0" />
      <path fill={`url(#${gC})`} d="M0 256c0 141 115 256 256 256l111-192-111-64-111 64L34 128Q1 185 0 256" />
      <path fill="#fff" d="M384 256a128 128 0 1 1-256 0 128 128 0 0 1 256 0" />
      <path fill={`url(#${gD})`} d="M360 256a104 104 0 1 1-208 0 104 104 0 0 1 208 0" />
    </svg>
  )
}

function PiAgentIcon({ className }: IconProps) {
  return (
    <svg viewBox="125 125 550 550" aria-hidden="true" focusable="false" className={className}>
      <path fill="#f09082" d="M165.3 165.3h352V400H400V282.6H165.3Z" />
      <path fill="#4d9abf" d="M165.3 282.7h117.3V400H400v117.4H282.6v117.3H165.3Z" />
      <path fill="#f1be58" d="M517.4 400h117.3v234.7H517.4Z" />
    </svg>
  )
}

function PythonIcon({ className }: IconProps) {
  const baseId = useId()
  const gA = `${baseId}-a`
  const gB = `${baseId}-b`
  return (
    <svg viewBox="6 6 116 116" aria-hidden="true" focusable="false" className={className}>
      <defs>
        <linearGradient
          id={gA}
          x1="70.3"
          x2="170.7"
          y1="1237.5"
          y2="1151.1"
          gradientTransform="matrix(.563 0 0 -.568 -29.2 707.8)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#5a9fd4" />
          <stop offset="1" stopColor="#306998" />
        </linearGradient>
        <linearGradient
          id={gB}
          x1="209.5"
          x2="173.6"
          y1="1098.8"
          y2="1149.5"
          gradientTransform="matrix(.563 0 0 -.568 -29.2 707.8)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#ffd43b" />
          <stop offset="1" stopColor="#ffe873" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${gA})`}
        d="M63.4 2Q57 2 51.6 3C41 4.8 39.2 8.7 39.2 15.8v9.4H64v3.2H30c-7.1 0-13.4 4.3-15.3 12.5a46 46 0 0 0 0 25.1c1.7 7.3 5.9 12.5 13 12.5h8.6V67.2c0-8.1 7-15.3 15.4-15.3h24.7c6.8 0 12.3-5.7 12.3-12.6V15.8C88.6 9.1 83 4.1 76.3 3q-6.5-1-13-1M50 9.6c2.6 0 4.7 2 4.7 4.7a4.7 4.7 0 1 1-9.3 0c0-2.6 2-4.7 4.6-4.7"
        transform="translate(0 10.3)"
      />
      <path
        fill={`url(#${gB})`}
        d="M91.7 28.4v11c0 8.4-7.2 15.6-15.4 15.6H51.6c-6.8 0-12.4 5.8-12.4 12.5v23.6c0 6.7 5.9 10.6 12.4 12.5a41 41 0 0 0 24.7 0c6.2-1.8 12.3-5.4 12.3-12.5v-9.4H63.9v-3.2h37c7.2 0 9.9-5 12.4-12.5a42 42 0 0 0 0-25.1c-1.8-7.1-5.2-12.5-12.3-12.5zM77.8 87.9c2.6 0 4.6 2.1 4.6 4.7s-2 4.7-4.6 4.7a4.7 4.7 0 0 1-4.6-4.7c0-2.6 2-4.7 4.6-4.7"
        transform="translate(0 10.3)"
      />
    </svg>
  )
}

function SweBenchIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 2100 2100" fill="none" aria-hidden="true" focusable="false" className={className}>
      <rect width="2100" height="2100" fill="#fff7ec" rx="373" />
      <path
        fill="#111827"
        d="M894 770c-1 2-29-13-34-16l-44-13V188c12-55 44-41 84-29 335 97 663 220 997 321q27 11 33 39c8 300 2 602 3 903-6 45-49 72-92 57l-358-142c-3-2-32-35-35-40-2-4-17-55-16-58 1-2 33 10 37 11l336 125c16 4 28-8 28-23V583q0-19-16-29c-277-97-553-199-831-291-17-6-54-21-69-23q-24-2-23 9zm-12 798c-2 3-45 33-49 35q-11 4-22 0c-101-49-211-87-311-136-7-4-21-7-18-17 2-9 52-47 63-38 101 49 213 86 314 135 7 4 30 11 23 21m409 80c-2 3-42 31-46 33q-5 3-13 4l-141-59q-13-7-2-17c8-7 47-34 58-32 42 21 98 35 137 58s13 7 7 14zm-36-116c18-4 91 39 114 44q8 4 4 12c-3 4-49 36-57 35-15-5-111-42-114-49-4-8-1-6 1-9s48-33 53-34zm-904-238c5-6 45-29 53-28 31 17 77 26 107 43s8 5 8 9c0 5-42 36-52 33l-111-44q-11-5-5-13m566 281q8 0 14 3c9 3 65 28 67 33 2 6 0 6-1 9l-41 31c-12 7-15 8-29 4s-59-25-65-29q-9-6-2-14c5-7 50-36 57-37m102-47q8-1 16 1c5 2 69 29 71 33 2 3 2 2 2 5-1 4-47 36-52 37-12 2-52-17-65-23s-25-8-19-20 45-33 47-33m-751-166-2-8c1-3 35-29 41-32 9-4 12-6 23-4 12 2 68 28 70 31q4 2 3 5c0 4-36 29-42 32-10 6-13 10-25 7-13-3-66-29-68-31m755 75c9-2 15 2 23 4s62 25 64 30c3 5 3 3 2 5-1 5-46 34-52 35q-8 1-14-1c-10-2-51-19-60-24s-14-7-8-16c5-8 42-32 45-33m68 92q-4-7 3-13c3-4 47-31 53-31s71 27 75 31q6 5 0 12l-38 27c-9 5-13 6-24 3-10-2-65-26-68-29zm-52 103h13c4 0 52 21 57 25q8 4 5 12c-2 5-54 37-61 38-7 0-56-21-63-25q-12-6-4-16c6-7 50-33 54-34zm-135-151h12c10 2 49 19 60 25 10 5 15 5 12 14s-34 29-38 31c-11 5-13 5-25 1-11-3-56-23-64-28-8-6-5-9-1-15 4-5 39-28 44-29zm-472-117c6 0 63 23 68 28q9 4 4 13c-3 7-46 35-55 35s-62-24-67-28q-10-5-4-13c5-6 48-34 54-35m230 12c10-1 76 23 80 32 4 8-26 28-34 32-7 5-12 9-26 6s-51-20-58-24q-12-5-7-15c4-8 39-29 45-31m481 301q7-1 13 2l48 20q8 6 3 14c-5 5-52 35-57 37q-8 1-16-2c-5-1-46-19-48-21q-4-7 2-13c3-4 50-36 55-37m-512-316c5 3-1 9-4 12-7 7-35 28-44 28-17 0-59-27-78-31q-4-3-4-7c1-6 42-35 50-35 9 0 31 10 37 13 7 3 13 12 22 15 9 4 20 4 21 4zm-160-148q8-1 14 1c6 2 46 18 53 22q9 5 8 11c-1 5-42 30-48 31q-8 1-16-2c-5-2-57-24-58-27q-1-3 2-7c3-4 39-27 45-28zm275 46 124 50c6 1-9 27-10 28q-4 3-9 1l-125-52q-4-1-1-5zm138 184c-1-3 34-51 37-52 3 0 69 26 73 30 3 4 2 2 2 5 0 6-46 37-54 38-8 0-56-19-58-21m-98-18s-4 7-4 11c-2 27 20 46 46 42s32-16 36-17c5 0 12 6 10 11-3 6-40 34-49 34l-94-38c-22-7 31-41 37-43 5-3 17-2 19 0zm-127-82c10-4 39-39 46-40 8-1 55 22 60 24q7 4 8 9c0 6-42 35-50 36-8 0-60-20-63-24q-4-5 0-5zm190 15c2 3-34 49-43 51-8 2-30-11-34-13-7-4-20-7-16-18 5-10 42-32 48-33s44 11 46 13zm-261-41c-3 2-61-24-61-27v-4c2-4 45-30 50-31 6-1 44 13 44 16s-26 25-32 37c-5 12-1 9-1 10z"
      />
      <path
        fill="#111827"
        d="M783 1188q-39 47-80 92c-28 29-53 54-70 60s-36-9-25-29c11-19 55-53 71-70 16-18 71-89 94-99 36-16 83-23 120-39 15-27 26-57 46-81 1 12 19 40 18 50-2 10-28 55-33 60-18 23-112 43-142 56zm564 19 30 92c-17-7-152-52-155-60-2-8 16-60 16-73z"
      />
      <path
        fill="#111827"
        d="M1213 870c-3-15-24-48-24-55s14-34 19-43c85-154 284-158 394-29 26 29 36 44 36 55 0 12-29 79-39 93-81 111-246 158-363 73s-27-26-29-26-22 26-22 28c0 3 36 26 41 30l50 25c17 8 78 25 86 36q29 89 54 180c16 60 8 49 13 67 6 17 54 56 66 65 12 10 27 17 30 21 8 12 1 25-13 25-24-2-79-55-96-75-28-32-44-106-56-150-12-43-18-65-25-98-66-13-141-39-184-93s-2-7-2-8l-22 8c-1 1 9 27 11 31 16 28 54 58 74 84s8 11 9 16c3 13-5 49-8 64-6 38-32 113-31 146 1 34 46 85 43 106-3 22-4 7-4 8l228 95c14 6 28 16 30 33 2 16 2 60 0 72-2 13-6 14-10 18l-292 216c-33 16-58 12-91-2-150-61-305-143-455-211-149-68-306-135-454-209q-7-9-9-19c-2-13-2-58-1-72 2-13 3-12 7-18 87-55 173-126 261-177 89-51 42-20 72-13s125 44 155 59c30 16 6 2 5 5-2 3-27 22-30 22l-145-58c-29-7-58 19-81 34-61 39-136 86-193 130-7 5-16 10-12 21l902 398q29 15 59 1c80-62 171-117 249-181s19-11 9-20l-496-209 16-28 245 98c-23-32-36-72-45-111 1-22 42-174 38-183-5-8-26-20-32-25q-48-43-77-99c-9 2-55 2-59 4q-4 4-1 5 19 54 33 108c8 37 9 32 5 44-4 11-50 63-63 78-13 14-32 29-42 41s-30 55-41 74c-11 18-31 57-53 71-21 15-34 20-47 10-24-21 26-40 35-51 32-38 51-111 82-149 30-37 86-79 88-86 2-8-57-130-53-154-11 1-46-31-51-29-5 1-33 36-39 43-53 49-188 126-260 106-97-25-41-200-6-259 4-7 29-37 29-40 0-2-10-16-11-20a335 335 0 0 0-246-155c-99-16-51-3-56-10-5-10-1-24 11-26 23-4 79 9 102 16 95 27 179 86 224 175 3-9 42-34 43-37s-8-31-10-37q-41-128-169-173c-11-4-49-12-54-17-9-7-6-23 5-26 15-5 62 13 78 19 82 34 133 89 163 171 31 82 12 45 14 47 2 1 33-10 40-10 118-11 193 87 159 198 27-39 23-91 6-132-18-42-5-1-4-3 2-7 33-27 41-31 81-43 187-16 228 69l18 44c-2-10 1-22 0-31zm-457 11c-60 7-70 109-1 97 68-13 63-103 1-97"
      />
      <path
        fill="#111827"
        d="M1151 1213c-2 3-69-31-80-30 2-30-11-57-16-86 22 10 55 16 75 28s29 24 30 26l1 8c0 3-8 52-10 54"
      />
    </svg>
  )
}

function RlvrIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={cn('text-agent-300 [[data-theme=light]_&]:text-agent-600', className)}
    >
      <path d="M7 8 3 12l4 4M17 8l4 4-4 4M14.5 5l-5 14" />
    </svg>
  )
}

function LangChainIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      className={cn('text-[#63c0ff] [[data-theme=light]_&]:text-[#0e74b8]', className)}
    >
      <path d="M7.53 15.98a7.53 7.53 0 0 0 0-10.65L2.21 0A7.5 7.5 0 0 0 0 5.33c0 2 .8 3.9 2.2 5.32zm11.14.49a7.54 7.54 0 0 0-10.65 0l5.33 5.32a7.54 7.54 0 0 0 10.65 0zM2.22 21.78a7.5 7.5 0 0 0 5.32 2.2v-7.52H.01c0 2 .8 3.91 2.2 5.32M20.73 8.6a7.53 7.53 0 0 0-10.65 0l5.32 5.32z" />
    </svg>
  )
}

function OpenAiIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      aria-hidden="true"
      focusable="false"
      className={cn('text-text-primary', className)}
    >
      <path d="M9.2 8.66V6.4q0-.3.24-.43L14 3.35a4 4 0 0 1 2.11-.52 4.54 4.54 0 0 1 4.67 4.57q0 .25-.03.54l-4.7-2.76a.8.8 0 0 0-.87 0zm10.61 8.8v-5.4a.8.8 0 0 0-.42-.74l-5.97-3.47 1.95-1.12a.4.4 0 0 1 .47 0l4.54 2.62a4.7 4.7 0 0 1 2.2 3.95 4.5 4.5 0 0 1-2.77 4.16m-12-4.76-1.96-1.14a.5.5 0 0 1-.24-.43V5.9a4.4 4.4 0 0 1 4.6-4.47q1.52.02 2.7.92L8.24 5.07a.8.8 0 0 0-.43.73zM12 15.13l-2.8-1.57v-3.33L12 8.66l2.8 1.57v3.33zm1.8 7.23q-1.52-.02-2.72-.93l4.69-2.71a.8.8 0 0 0 .43-.74v-6.9l1.97 1.15q.25.14.24.42v5.24a4.44 4.44 0 0 1-4.61 4.47m-5.64-5.3L3.6 14.43a4.7 4.7 0 0 1-2.18-3.95A4.5 4.5 0 0 1 4.2 6.33v5.42q0 .49.43.74l5.95 3.45-1.95 1.12a.4.4 0 0 1-.48 0m-.26 3.9a4.5 4.5 0 0 1-4.67-4.52q.01-.3.05-.57l4.69 2.7a.8.8 0 0 0 .85 0l5.97-3.44v2.26q0 .28-.23.43L10 20.43q-.95.53-2.11.52m5.9 2.82a5.95 5.95 0 0 0 5.82-4.75A5.96 5.96 0 0 0 22 8.85q.19-.75.2-1.5a5.93 5.93 0 0 0-7.83-5.64A6 6 0 0 0 10.2 0a5.95 5.95 0 0 0-5.83 4.76A5.95 5.95 0 0 0 2 14.94q-.19.75-.2 1.5a5.93 5.93 0 0 0 7.83 5.63 6 6 0 0 0 4.17 1.72z" />
    </svg>
  )
}

function OpenHandsIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" className={cn('text-text-secondary', className)}>
      <path
        fill="#fde047"
        d="M4.8 6.3q1-.2 1 2c0-1.4.5-1.6 1-1.6q1 0 .9 1.8l-.3 3.8c-.2 3.7.4 2.6.5 2.4.2-.5.8-1.6 1.6-2.2 1-.8 1.5.2 1.3.5s-1 1.5-1.3 2.7q-.6 1.6-1.6 2.5c-1.1 1-3.8 1-5.3.3-1.6-.7-1.9-2.2-2-2.8q-.2-1.6 0-2.5l-.2-3Q.4 9 1 9c.4 0 1 .2 1 1V8.4q.2-1 .8-1c.4 0 1 0 1 1v-1q0-.9.8-1m14.5 0q.9.1.8 1v1c0-1 .6-1 1-1 .3 0 .9.3.9 1V10Q22 8.8 23 9q.7 0 .6 1.2l-.2 3c0 .5.2 1.6 0 2.5-.1.6-.4 2.1-2 2.8-1.5.7-4.2.6-5.3-.3a6 6 0 0 1-1.6-2.5c-.3-1.2-1.1-2.4-1.3-2.7s.3-1.3 1.3-.5c.8.6 1.4 1.7 1.6 2.2 0 .2.7 1.3.5-2.4l-.3-3.8q0-1.9.9-1.8c.5 0 1 .2 1 1.6q0-2.2 1-2"
      />
      <path
        fill="#111827"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M4.8 6h.6l.5.5v.1q.5-.3 1-.3l.5.2q.3 0 .4.4.3.7.2 1.6v2.1l-.2 1.7v1.9a6 6 0 0 1 1.5-2q.4-.3 1-.4l.6.2.4.6v.6c-.2.3-1 1.5-1.4 2.7a6 6 0 0 1-1.6 2.6q-1.2.8-2.8.8-1.7.2-3-.4c-1.7-.8-2-2.5-2.2-3v-2.7l-.2-3q0-.7.2-1 .3-.6.9-.6l.6.1v-.4q0-.8.4-1A1 1 0 0 1 3.5 7l.3-.6Q4 6 4.8 6m2 1-.4.2-.2 1V10L6 12.6h-.3l-1.8.3-2 .3v-.4L1.6 10l-.2-.6-.4-.1q-.2 0-.3.2v.7l.2 3v.5l-.1.6v1.4c.2.6.5 1.9 1.8 2.5q1.1.4 2.7.4 1.5 0 2.3-.7T9 15.6c.4-1.2 1.2-2.4 1.4-2.8l-.1-.2h-.2l-.5.2c-.7.6-1.3 1.6-1.4 2l-.3.4-.2.2-.5-.2-.2-.4-.1-.5v-2l.1-1.8.2-2q0-1-.2-1.2V7zM3 7.8l-.3.1-.2.5V10l.1 2.2 1-.1v-4q0-.4-.2-.5zm1.9-1-.4.2-.2.5V12l1-.2.2-1.8V8.2q0-1-.2-1.3l-.1-.2zM19.4 6q.6 0 1 .5l.2.6a1.4 1.4 0 0 1 1.4.2q.4.3.4 1v.5l.6-.1q.6 0 1 .5v1.2l-.1 2.9v2.6c-.2.6-.5 2.3-2.2 3q-1.4.6-3 .5t-2.8-.8a6 6 0 0 1-1.6-2.6c-.4-1.2-1.2-2.4-1.4-2.7v-.6q0-.3.4-.6l.7-.2q.4 0 .9.4a6 6 0 0 1 1.5 2v-2l-.2-1.6-.1-2q0-1.1.2-1.7l.4-.4.6-.2q.4 0 .8.3l.1-.1.5-.5zm-2.1 1.2H17l-.1.2q-.2.2-.2 1.2l.2 2 .1 1.7v2.6l-.3.4-.4.2-.3-.2-.3-.4c-.1-.4-.7-1.4-1.4-2l-.5-.2h-.2v.2c.1.4 1 1.6 1.3 2.8q.6 1.7 1.4 2.3t2.3.7q1.6 0 2.7-.4c1.3-.6 1.6-2 1.7-2.5l.1-1.4v-1.1l.1-3v-.7l-.3-.2-.4.2-.1.4v.2l-.2 2.7v.4l-2.1-.3-2.1-.3-.1-2.6-.1-1.7q0-1-.2-1.1zm3.9.6h-.4l-.2.6v3.9l1 .1.1-2.2V8.3l-.2-.5zm-1.9-1H19l-.1.2q-.3.3-.3 1.3l.1 1.7.1 2 1 .2V6.9a.4.4 0 0 0-.5-.2"
      />
      <path
        fill="currentColor"
        d="m9 3.9.4.1 1.2 2a.4.4 0 0 1-.7.4l-1.1-2zm5.6.1a.4.4 0 0 1 .6.4l-1.1 2a.4.4 0 0 1-.7-.4zM12 3q.3 0 .4.4v2.3a.4.4 0 0 1-.8 0V3.4q0-.4.4-.4"
      />
    </svg>
  )
}

function HermesIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 28 28" aria-hidden="true" focusable="false" className={className}>
      <rect width="28" height="28" rx="6" fill="#f2f5f4" />
      <g transform="translate(2 2)" fill="#0d1117" fillRule="evenodd" clipRule="evenodd">
        <path d="m6 12.8.3.2v.1zm2.4-3.4h.7l.6.2h.1-.6L9 9.4l.6.1.8.5h.1l.1.1h.3q0 .2.1.1 0 .2-.3.2v.2q.1.2-.4.2v.1h-.1v.2H10v.1h-.3v.1H8.3Q8.2 11 8 11h.2l.5.1h.6q.5 0 .7-.4l.2-.2-.4-.3q0 .2-.2.2v.3l-.2.2h-.6l-.2-.2v-.2q-.2 0-.1-.4V10l-.4.4h-.2v-.2l.1-.4h-.2q.2-.3.6-.5" />
        <path d="M12 0h1.4l2.5.9a7 7 0 0 1 3 2.6l.7 1.5.7 1.7.4 2 .3 1.5.5 2.1 1.2 4.8V19l-.2 1.2-1 1.6v.2l.6-.6q.6-.7 1-1.5l.3-1.7q0-.6-.3-1.2v-.1h.1l.3.4q.5.7.5 1.7a4 4 0 0 1-.5 2q-.5.9-1.5 1.4l-.6.3-.3.4v.6l-.2.1-.1-.1v-.2l-.4-.9-.7-1-1-.4-.6-.2h-.2l.5.2a4 4 0 0 1 2 1.6l.2.5v.6h-.1l-.1-.2-.1-.2-1.4-1.7-.6-.3-1.1-.2h-.6l-.8.4-.8.7-1 1-.3.6v.1h-.4v-.4q0-.5.4-1l.1.1 1-1.1.9-.6h-.1l-.5.2q-.6.1-1.1.5l-.4.4-1 1.7-.1.1v.1h-.6l.4-.5.7-.9.1-.1.8-1 .3-.2H14l-.7.5-1.2.7-1 .5.1-.3-.4.3-.4.5-.4.4-.1.1H8.8v-.3h-.2v.3h-.2l.2-.3q-.4 0-.6.3H5.2l.5-.7q.6-.7.7-1.6l-.4.4q-.4.5-1 .5l-.9-.1q-.6-.3-.7-1.1 0-.2-.2-.2L2 20.6a2 2 0 0 1-.8-1.1L1 18.2l.2.5q0 .4.5.9l.9.5h1l.7-.5q.5-.4.6-1.2v-.1.2q-.6.8-1.3 1.1-.5.3-1 .2l-1-.7-.4-.9v-.9c0-.4.5-1.2.7-1.3v.2l-.1.3-.1.9.2.6q.3.4.6.4h.8l.3-.6q.3-.5.3-1.1l.2-1V15l.1-.7.1-.7V13l.1-.5V12l.1-.7V11l-.6-.4-.2-.4h-.2l.3.5.2.3.2.2H4a3 3 0 0 1-1.3-.9Q2 9.7 2 8.7v-1q0-1 .4-1.8L3 4.8l.7-1q.8-.9 1.7-1.5A13 13 0 0 1 11.3 0zm-2 22.8-.2.2-.6.9.5-.5.3-.4zm1.7-3.7-.7.6-.3.4-.4.3h-.6v.2l.5.7.4.7.1.4h.2l.9-.5.6-.3 1-.7h.1l-.8-.5-.5-.5-.4-.6zm-5.9.3-.1.3-.5 1q-.3.4-.8.5h-.9v.2l.5.2h.5l.4-.2q.4-.3.6-.7l.3-1.1zm15-4.6v.6l.2.6v1l-.2 1-.4 1.5v.1l.3-.3q.5-.5.6-1 .3-.7.1-1.6 0-.9-.6-1.9m-15-6.5.4.8v.2l-.9.2.2.1v.2l.5.4.2.6q-.2.8-.7 1.2h-.2l-.1.3v.2l.4.5.2.3v.7l.1.1h.5l.5.3.4.2h.3v.2l-.3.1H7h.2q-.5-.3-.9-.1v.3q-.2-.1 0-.3a.2.2 0 0 0-.3.2l.2.2h.5l-.3.2v.1h-.2l-.2-.2v-.6q-.1 0 0-.2h-.1l-.2-.4v-.4l.1-.1v-.2l-.1-.4-.5-.5-.1.6.2 1q.1.8.5 1.2l1 1.8q.3.3.7.3H8l.9-.2h.5l.6.2 1 1.3q0 .2.1 0l.4-.3v-2.1l.4-2.3.3-1.5.2-1.9v-1q0-.2-.2-.2l-.6-.1q-.2 0-.2-.2v-.2l-.1.2-.1.1H9.4L9.2 9q0-.1-.2 0l-.5.1-.7.4-.3.2h-.2v-.2l.3-.3H7q-.2.2-.4 0L6 8.4zm8.6 9h-.2l-.6.4-.3.2v.6l.3.1h.3q.4 0 .6-.3v-.9zm-.3-2.5-.3 1-.4 1.3.8-.5zm3.1-8 .1.2.3.7.5 2 .6 1.9.3 1.1.2.8.1.6.1.4V14l-.1-.6v-.2L19 12l-.6-2-.5-1.7-.2-.7-.1-.4-.1-.3zm-11 7.5.4.1zm-1-3.5v.8q.1.3.4.1l-.1-.3v-.2l-.2-.2zm0-1-.4.1v.5h.6l.5.2.1.1-.1-.3H5q.4-.2.7 0 0-.2-.2-.3l-.3-.1zm10.3.3-.6.3.2.1h1.4l-.5-.3zM8 6.5l.2 1 .5 1v.2H9l-.4-1q-.4-.6-.6-1.3m2.4-6h-.6L9 .7l-.9.3H10l1.3.6a6 6 0 0 1 2.3 2.7l.7 2.4.1.2q.2 0 .3.2l-.2.3-.2.3.3-.3.1-.3v-.2l-.1-.1q-.2 0-.2-.2t.2-.4h.3l.5-.1q.2 0 .2.2l-.1.3h-.1a.1.1 0 0 0 0 .2l.2.4.6.3h.1l-.6-.3-.1-.1-.2-.2.2-.2.1-.2-.2-1-.8-2-1.4-1.8-1.2-.8-1-.3zM4.1 3.9 4 4l-.4.4-.2.2q-.4.3-.6.9v.2H3V6l-.2.5L3 6l1-2zm.1.6-.2.2h-.2q-.2 0-.3.2l-.2.6-.1.3h.4v.3l-.1.1v-.1l.3-.4.1-.1V6l.3-.1v.2l.5-1h-.4l.1-.5q0 .3-.3.1v-.3zm2-.7-.2.4-.5.7q-.1.3-.6.5v-.1l.2-.6L5 5l-.5 1h.1q.2 0 .3-.2l.1-.1.2-.1h.1v.1l.1.2V6L6 4.6zm4-.3.2.6v.4l-.1-.1h-.1v.2l-.3.2h-.1v-.1h-.2l-.4.2v.4l.1.1q.3 0 .7.3l.1-.2h.3v.2-.4l.4.6v-.6h.1l.2.5v-.4h.3c0-.2-.4-1-.8-1.5zm-2.6.7-.2.6-.2.2h-.6l-.4-.2H6v.7h.8l.5-.2h.1l.1.2v-.2l.2.2zm.3.3.1.6h.9l.2.2h.1V5l-.3-.6zm10-1.8.2.5v.5H18l-.2-.2-.3-.3h-.1l.2.3v.2h-.3l-.2.1V4q.2.2 0 .2l-.1.2h-.2l-.7-.1L16 4l-.1-.2v.5h-.6v.2h.3l.5.3.2.3v-.3l.1.1.2.3v.1h.1l-.4-1 1 .4.2-.2h.1l.3.5.1.3V5l-.3-.6q.3.1.6.8l-.1-.5v-.3h.1v-.1l.3.3-.2-.5h.2v-.8l.3.4V4l-.3-.6zm-6.5.3v.4l-.3.1-.1.4-.1.1v.2l.1.2.1.1h.3l.2.1.2-.1h.3v-.3h.1v-.7q.2 0 .3.3l.5.8h.4l-.2-.4H13l-.5-.9-.3-.2-.3.3h-.2z" />
      </g>
    </svg>
  )
}

function ClaudeIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" className={className}>
      <path
        fill="#d97757"
        d="m4.7 15.96 4.73-2.65.08-.23-.08-.13H9.2l-.79-.05-2.7-.07-2.34-.1-2.26-.12-.57-.12-.54-.7.06-.36.48-.32.68.06 1.52.1 2.28.16 1.65.1 2.45.25h.39l.05-.15-.13-.1-.1-.1-2.36-1.6-2.55-1.68-1.34-.97-.72-.5-.37-.46-.16-1 .66-.73.88.06.23.06.89.69 1.9 1.48L8.9 8.6l.36.3.15-.1.02-.07-.17-.28L7.9 6.02l-1.45-2.5-.64-1.02-.17-.62a3 3 0 0 1-.1-.73L6.28.13 6.7 0l1 .13.41.37.62 1.41 1 2.23 1.56 3.03.46.9.24.83.09.26h.16V9l.12-1.7.24-2.1.23-2.7.08-.76.38-.9.74-.5.59.28.48.69-.07.44-.28 1.85-.56 2.9-.37 1.95h.21l.25-.25.98-1.3 1.65-2.07.73-.81.85-.9.55-.44h1.04l.76 1.13-.34 1.16-1.07 1.35-.88 1.14-1.26 1.7-.8 1.36.08.11.19-.02 2.85-.6 1.55-.28L23 9.42l.83.4.1.39-.34.8-1.97.49-2.3.46-3.44.81-.05.03.05.06 1.55.15.66.04h1.63l3.02.22.79.52.47.64-.08.49-1.21.62-1.64-.4-3.83-.9-1.31-.33h-.19v.1l1.1 1.08 2 1.8 2.51 2.34.13.57-.32.46-.34-.05-2.2-1.66-.86-.74-1.93-1.62h-.12v.17l.44.65 2.35 3.52.12 1.08-.17.35-.61.21-.67-.12-1.37-1.92-1.42-2.17-1.14-1.94-.14.08-.67 7.25-.32.37-.73.28-.6-.46-.33-.75.32-1.47.4-1.93.3-1.53.3-1.9.16-.63v-.04l-.15.02-1.43 1.96-2.18 2.95-1.73 1.84-.41.17-.72-.37.07-.66.4-.6 2.39-3.03 1.44-1.88.93-1.09-.01-.16h-.05l-6.35 4.12-1.13.15-.49-.46.07-.75.23-.24 1.9-1.31"
      />
    </svg>
  )
}

function CodexIcon({ className }: IconProps) {
  const id = useId()
  return (
    <svg viewBox="2.5 2.5 19 19" aria-hidden="true" focusable="false" className={className}>
      <defs>
        <linearGradient id={id} x1="12" x2="12" y1="3" y2="21" gradientUnits="userSpaceOnUse">
          <stop stopColor="#b1a7ff" />
          <stop offset="0.5" stopColor="#7a9dff" />
          <stop offset="1" stopColor="#3941ff" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${id})`}
        d="M9.06 3.34a4.6 4.6 0 0 1 2.29-.3 4.6 4.6 0 0 1 2.7 1.29h.05a4.6 4.6 0 0 1 3.05.27l.05.03.11.05a4.6 4.6 0 0 1 2.19 2.4q.3.76.31 1.6a4 4 0 0 1-.13 1.22.1.1 0 0 0 .03.11q.9.91 1.18 2.17.45 2.14-.88 3.86l-.14.16a4.6 4.6 0 0 1-2.2 1.4.1.1 0 0 0-.08.07A4.54 4.54 0 0 1 13.14 21a4.5 4.5 0 0 1-3.16-1.3.1.1 0 0 0-.1-.03 4 4 0 0 1-1.2.14 4.4 4.4 0 0 1-1.95-.46A4.5 4.5 0 0 1 5.12 18q-.24-.3-.42-.62a6 6 0 0 1-.37-.96 4.6 4.6 0 0 1-.01-2.3v-.05l-.02-.05a4.5 4.5 0 0 1-1.04-1.65 4 4 0 0 1-.25-1.2 5 5 0 0 1 .14-1.6A4.7 4.7 0 0 1 6.33 6.4a.1.1 0 0 0 .07-.06 5 5 0 0 1 .83-1.62 4.5 4.5 0 0 1 1.83-1.39m3.49 10.57a.64.64 0 0 0 0 1.27h3.63a.64.64 0 1 0 0-1.27zM8.46 9.23a.64.64 0 0 0-1.1.63l1.27 2.23-1.27 2.13a.64.64 0 1 0 1.1.65l1.45-2.45a.6.6 0 0 0 0-.64z"
      />
    </svg>
  )
}

function LinuxTuxIcon({ className }: IconProps) {
  return (
    <svg viewBox="4 4 40 40" aria-hidden="true" focusable="false" className={className}>
      <path
        fill="#eceff1"
        d="m20.1 16.2.1 2.3-1.6 3-2.5 4.9-.5 4.1 1.8 5.8 4.1 2.3h6.2l5.8-4.4 2.6-6.9-6-7.3-1.7-4.1z"
      />
      <path
        fill="#263238"
        d="M34.3 21.9c-1.6-2.3-2.9-3.7-3.6-6.6s.2-2.1-.4-4.6A8 8 0 0 0 29 7.8a4 4 0 0 0-1.7-1.2c-.9-.5-3-1.3-5.6.1-2.7 1.4-2.4 4.4-1.9 10.5q0 .6-.3 1.3-.7 1.3-1.7 2.4-1.1 1.5-1.9 3.1c-1.2 2.3-2.3 5.2-2 6.3.5-.1 6.8 9.5 6.8 9.7l3.6-.1c2.1-.1 3.3-.2 5 .2l-.1-.9.2-1.8.3-1.6a10 10 0 0 1-4.5 2.2c-1.5.3-4-.2-5.2-1.7l.4-.1q.5-.1.7-.4.3-.8-.1-1.3c-.4-.5-1.7-1.4-2.4-2l-1.5-1.3-.8-.8-.4-.5q-.3-.7-.2-1.9.2-1.6 1-3l.7-1.2s-1.7 4.2-.8 5.5c0 0 .1-1.3.5-2.6.3-.9.8-2.2 1.4-2.9s2.1-3.3 2.2-4.9l.1-1.9c-.4-.4 6.6-1.4 7-.3l2.3 5.9q.7 1.3 1.2 2.7.5 1.8.5 4.1l-.1 1.3c.2 0 4.1-4.2-.5-7.7 0 0 2.8 1.3 2.9 3.9.1 2.1-.8 3.8-1 4.1l2.2.9 1.2-.3.4-1.4c.7-2.3-1-6-2.6-8.3"
      />
      <g fill="#eceff1" transform="translate(0 -2)">
        <ellipse cx="21.6" cy="15.3" rx="1.3" ry="2" />
        <ellipse cx="26.1" cy="15.2" rx="1.7" ry="2.3" />
      </g>
      <g fill="#212121" transform="translate(0 -2)">
        <ellipse cx="21.7" cy="15.5" rx="1.2" ry="0.7" transform="rotate(-97.2 21.7 15.5)" />
        <ellipse cx="26" cy="15.6" rx="1" ry="1.3" />
      </g>
      <path
        fill="#ffc107"
        d="M39.3 35.6q-.7-.2-1.7-1.4c-.3-.5-.2-1.9-.7-2.5-.3-.4-.7-.2-.8-.2-.9.2-3 1.6-4.4 0q-.3-.4-1-.5c-.7-.1-.7.2-.9.6s-.2.7-.2 1.7l-.1 2.4-.5 3.7q0 1.6.7 2.1.4.5 1.9.5c1.5 0 1.8-.4 2.5-1.1.5-.5.9-.7 2.3-1.7l3.1-1.9q.4-.1.5-.9-.1-.7-.7-.8m-20.1.3L17.4 33c-.6-1-1.9-2.9-2.7-2.9q-.8 0-1.3.7-.6 1-1.5 1.8c-.6.5-2.3.4-2.7 1s.4 1.5.4 3c0 .6-.5 1-.6 1.4q-.2.7 0 1.2c.4.6.9.8 4.3 1.5 1.8.4 3.5 1.4 4.6 1.5s3 0 3-2.7c.1-1.6-.8-2-1.7-3.6m1.9-18.1q-1-.5-1.1-1.4c-.1-.9.4-.8 1-1.3.1-.1 1.2-1.1 2.3-1.1s2.4.7 2.9.9c.9.2 1.8.4 1.7 1.1-.1 1-.2 1.2-1.2 1.7-.7.2-2 1.3-2.9 1.3l-1.4-.1q-.5-.2-1.3-1.1"
      />
      <path
        fill="#634703"
        d="m20.9 17 .8.5.5.2h.9q.8 0 1.9-.6l1.3-.7q1-.5.8-.7t-1.1.4l-1.7.9-1 .3h-.9l-.8-.2-.4-.2-.8-.6-.1.1zm3-2.2.4.3.2.1q.1-.2-.1-.3c0-.2-.5-.2-.5-.1m-1.6.2.2.1.3-.2q.3-.2-.2-.2z"
      />
      <path
        fill="#455a64"
        d="M32 32.7v.3q.4.5 1.1.5a2 2 0 0 0 1.5-.8l.2-.3.4-.6-.1-.2q-.2-.3-.8-.5l-1-.2q-1.3 0-1.7.5l.1.1q.3.3.3.7z"
      />
    </svg>
  )
}

function OpenCodeIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      aria-hidden="true"
      focusable="false"
      className={cn('text-text-primary', className)}
    >
      <path d="M16 12H8v6h8v-6z" fillOpacity="0.32" />
      <path d="M16 6H8v12h8V6zm4 16H4V2h16v20z" />
    </svg>
  )
}

function CursorIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      aria-hidden="true"
      focusable="false"
      className={cn('text-text-primary', className)}
    >
      <path d="M22.1 5.68 12.5.14a1 1 0 0 0-1 0L1.9 5.68a.8.8 0 0 0-.43.73v11.18c0 .3.16.58.42.73l9.61 5.55a1 1 0 0 0 1 0l9.6-5.55a.8.8 0 0 0 .43-.73V6.41a.8.8 0 0 0-.42-.73zm-.6 1.18-9.27 16.06c-.07.1-.23.06-.23-.06V12.34a.6.6 0 0 0-.3-.51L2.6 6.57c-.11-.06-.07-.23.06-.23H21.2c.26 0 .42.29.3.52" />
    </svg>
  )
}

function K3sIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      className={cn('text-accent-300 [[data-theme=light]_&]:text-accent-700', className)}
    >
      <path d="M21.46 2.17H2.54A2.55 2.55 0 0 0 0 4.71V19.3a2.55 2.55 0 0 0 2.54 2.54h18.92A2.55 2.55 0 0 0 24 19.29V4.7a2.55 2.55 0 0 0-2.54-2.54Zm-11.32 14.3-4.62 2.68a1.24 1.24 0 1 1-1.24-2.14l4.62-2.68a1.24 1.24 0 1 1 1.24 2.14m1.82-4.1a1.24 1.24 0 0 1-1.24-1.23l.02-5.32a1.24 1.24 0 0 1 1.24-1.23 1.24 1.24 0 0 1 1.24 1.24l-.03 5.32a1.24 1.24 0 0 1-1.23 1.23m8.17 6.33a1.24 1.24 0 0 1-1.7.45l-4.61-2.67a1.24 1.24 0 1 1 1.23-2.14l4.62 2.67a1.24 1.24 0 0 1 .46 1.69" />
    </svg>
  )
}

function NodeJsIcon({ className }: IconProps) {
  const baseId = useId()
  const gA = `${baseId}-a`
  const gB = `${baseId}-b`
  const gC = `${baseId}-c`
  return (
    <svg viewBox="0 0 128 128" aria-hidden="true" focusable="false" className={className}>
      <defs>
        <linearGradient
          id={gA}
          x1="34.5"
          x2="27.2"
          y1="15.5"
          y2="30.4"
          gradientTransform="translate(-129.2 -73.7) scale(6.18523)"
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor="#3f873f" />
          <stop offset="0.3" stopColor="#3f8b3d" />
          <stop offset="0.6" stopColor="#3e9638" />
          <stop offset="0.9" stopColor="#3da92e" />
          <stop offset="1" stopColor="#3dae2b" />
        </linearGradient>
        <linearGradient
          id={gB}
          x1="30"
          x2="50.5"
          y1="23.4"
          y2="8.3"
          gradientTransform="translate(-129.2 -73.7) scale(6.18523)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0.1" stopColor="#3f873f" />
          <stop offset="0.4" stopColor="#52a044" />
          <stop offset="0.7" stopColor="#64b749" />
          <stop offset="0.9" stopColor="#6abf4b" />
        </linearGradient>
        <linearGradient
          id={gC}
          x1="21.9"
          x2="40.6"
          y1="22.3"
          y2="22.3"
          gradientTransform="translate(-129.2 -73.7) scale(6.18523)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0.1" stopColor="#6abf4b" />
          <stop offset="0.3" stopColor="#64b749" />
          <stop offset="0.6" stopColor="#52a044" />
          <stop offset="0.9" stopColor="#3f873f" />
        </linearGradient>
      </defs>
      <path fill={`url(#${gA})`} d="M67 .8a6 6 0 0 0-6 0l-50 29A6 6 0 0 0 8 35v58a6 6 0 0 0 3 5.2l49.8 29a6 6 0 0 0 6 0l49.9-29a6 6 0 0 0 3-5.2V35a6 6 0 0 0-3-5.2z" />
      <path fill={`url(#${gB})`} d="m116.9 29.8-50-29-1.6-.6-56 96.6 1.6 1.4 50 29q2.2 1.2 4.6.6l52.7-97z" />
      <path fill={`url(#${gC})`} d="M116.9 98.2a7 7 0 0 0 3-3.8L65 .1a6 6 0 0 0-4.3.7L11.1 29.6 64.7 128q1.2-.2 2.3-.7z" />
    </svg>
  )
}

function UbuntuIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" className={className}>
      <path
        fill="#e95420"
        d="M17.61.46a3.4 3.4 0 0 0-3.41 3.4 3.4 3.4 0 0 0 3.41 3.42 3.4 3.4 0 0 0 3.41-3.41A3.4 3.4 0 0 0 17.61.46M12.92.8c-4-.02-7.78 2.14-9.77 5.65h.26a5 5 0 0 1 2.58.73 8.3 8.3 0 0 1 6.7-3.58A5 5 0 0 1 13.72.83zm9.23 5a5 5 0 0 1-1.92 2.24 8.4 8.4 0 0 1-.27 8.3 5 5 0 0 1 1.63 2.54 11.2 11.2 0 0 0 .56-13.09M3.4 7.92A3.4 3.4 0 0 0 0 11.34a3.4 3.4 0 0 0 3.41 3.41 3.4 3.4 0 0 0 3.41-3.4 3.4 3.4 0 0 0-3.41-3.42m2.03 7.87a5 5 0 0 1-2.92.36 11.1 11.1 0 0 0 8 6.7 11 11 0 0 0 2.42.24 5 5 0 0 1-1-2.85 9 9 0 0 1-.84-.13 8.3 8.3 0 0 1-5.66-4.32m11.4.93a3.4 3.4 0 0 0-3.4 3.4 3.4 3.4 0 0 0 3.4 3.42 3.4 3.4 0 0 0 3.41-3.41 3.4 3.4 0 0 0-3.4-3.41"
      />
    </svg>
  )
}

/** Renders the calibrated vector icon for a catalog app, machine image, or fallback. */
export function TemplateIcon({
  id,
  className,
}: {
  id: TemplateIconId
  className?: string
}) {
  const iconClass = cn('size-5 shrink-0', className)
  switch (id) {
    case 'grafana':
      return <GrafanaIcon className={iconClass} />
    case 'openclaw':
      return <OpenClawIcon className={iconClass} />
    case '9router':
      return <NineRouterIcon className={iconClass} />
    case 'n8n':
      return <N8nIcon className={iconClass} />
    case 'base':
      return <BaseBrandIcon className={iconClass} />
    case 'docker':
      return <DockerIcon className={iconClass} />
    case 'hosted-builder':
      return <HostedBuilderIcon className={iconClass} />
    case 'chromium':
      return <ChromiumIcon className={iconClass} />
    case 'pi-agent':
      return <PiAgentIcon className={iconClass} />
    case 'python':
      return <PythonIcon className={iconClass} />
    case 'swe-bench':
      return <SweBenchIcon className={iconClass} />
    case 'rlvr':
      return <RlvrIcon className={iconClass} />
    case 'langchain':
      return <LangChainIcon className={iconClass} />
    case 'openai':
      return <OpenAiIcon className={iconClass} />
    case 'openhands':
      return <OpenHandsIcon className={iconClass} />
    case 'hermes':
      return <HermesIcon className={iconClass} />
    case 'claude':
      return <ClaudeIcon className={iconClass} />
    case 'codex':
      return <CodexIcon className={iconClass} />
    case 'linux':
      return <LinuxTuxIcon className={iconClass} />
    case 'opencode':
      return <OpenCodeIcon className={iconClass} />
    case 't3code':
      return <SquareTerminal className={cn(iconClass, 'text-tone-agent')} aria-hidden="true" />
    case 'cursor':
      return <CursorIcon className={iconClass} />
    case 'k3s':
      return <K3sIcon className={iconClass} />
    case 'nodejs':
      return <NodeJsIcon className={iconClass} />
    case 'ubuntu':
      return <UbuntuIcon className={iconClass} />
    case 'velos':
      return <Sparkles className={cn(iconClass, 'text-tone-agent')} aria-hidden="true" />
    case 'snapshot':
      return <Camera className={cn(iconClass, 'text-tone-info')} aria-hidden="true" />
    case 'app':
      return <Boxes className={cn(iconClass, 'text-secondary-luminous [[data-theme=light]_&]:text-accent-700')} aria-hidden="true" />
    case 'image':
    default:
      return <Layers className={cn(iconClass, 'text-text-muted')} aria-hidden="true" />
  }
}

const TILE_SIZES = {
  xs: { box: 'size-7 rounded-md', glyph: 'size-5' },
  sm: { box: 'size-8 rounded-md', glyph: 'size-5' },
  md: { box: 'size-10 rounded-lg', glyph: 'size-6' },
  lg: { box: 'size-11 rounded-lg', glyph: 'size-6' },
} as const

/**
 * Framed icon medallion that gives every template and app card uniform optical weight
 * across mixed full-color, monochrome, and badge-shaped vector marks.
 */
export function TemplateIconTile({
  id,
  size = 'md',
  tone = 'image',
  selected = false,
  className,
}: {
  id: TemplateIconId
  size?: keyof typeof TILE_SIZES
  tone?: 'app' | 'image' | 'snapshot'
  selected?: boolean
  className?: string
}) {
  const dims = TILE_SIZES[size]
  return (
    <span
      data-template-icon={id}
      aria-hidden="true"
      className={cn(
        'inline-flex shrink-0 items-center justify-center ring-1 ring-inset transition-colors',
        dims.box,
        selected
          ? 'bg-surface-sunken/90 ring-border-brand/60 [[data-theme=light]_&]:bg-surface-raised'
          : tone === 'app'
            ? 'bg-surface-sunken/85 ring-secondary-border/55 group-hover/template:ring-secondary-border group-hover:ring-secondary-border [[data-theme=light]_&]:bg-surface-raised'
            : 'bg-surface-sunken/85 ring-border-subtle group-hover/template:ring-border-default group-hover:ring-border-default [[data-theme=light]_&]:bg-surface-raised',
        className,
      )}
    >
      <TemplateIcon id={id} className={dims.glyph} />
    </span>
  )
}
