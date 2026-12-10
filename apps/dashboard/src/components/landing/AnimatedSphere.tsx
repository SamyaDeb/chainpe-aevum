/** The house-style rotating character sphere (canvas). Ink follows the theme (--text); still when reduced motion is asked for. */
import { useEffect, useRef } from 'react';

const CHARS = '░▒▓█▀▄▌▐│─┤├┴┬╭╮╰╯';

export function AnimatedSphere({ className = '' }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    let time = 0.6;
    let frame = 0;
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const r = canvas.getBoundingClientRect();
      canvas.width = r.width * dpr;
      canvas.height = r.height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener('resize', resize);
    const render = () => {
      const r = canvas.getBoundingClientRect();
      const ink =
        getComputedStyle(document.documentElement).getPropertyValue('--text').trim().split(/\s+/).join(',') || '0,0,0';
      ctx.clearRect(0, 0, r.width, r.height);
      const cx = r.width / 2;
      const cy = r.height / 2;
      const radius = Math.min(r.width, r.height) * 0.48;
      ctx.font = '12px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const pts: Array<{ x: number; y: number; z: number; c: string }> = [];
      for (let phi = 0; phi < Math.PI * 2; phi += 0.15)
        for (let theta = 0; theta < Math.PI; theta += 0.15) {
          const x = Math.sin(theta) * Math.cos(phi + time * 0.5);
          const y = Math.sin(theta) * Math.sin(phi + time * 0.5);
          const z = Math.cos(theta);
          const ry = time * 0.3;
          const nx = x * Math.cos(ry) - z * Math.sin(ry);
          const nz = x * Math.sin(ry) + z * Math.cos(ry);
          const rx = time * 0.2;
          const ny = y * Math.cos(rx) - nz * Math.sin(rx);
          const fz = y * Math.sin(rx) + nz * Math.cos(rx);
          pts.push({
            x: cx + nx * radius,
            y: cy + ny * radius,
            z: fz,
            c: CHARS[Math.floor(((fz + 1) / 2) * (CHARS.length - 1))]!,
          });
        }
      pts.sort((a, b) => a.z - b.z);
      for (const p of pts) {
        ctx.fillStyle = `rgba(${ink}, ${0.15 + (p.z + 1) * 0.35})`;
        ctx.fillText(p.c, p.x, p.y);
      }
      time += 0.012;
      if (!still) frame = requestAnimationFrame(render);
    };
    render();
    return () => {
      window.removeEventListener('resize', resize);
      cancelAnimationFrame(frame);
    };
  }, []);
  return <canvas ref={ref} className={`block h-full w-full ${className}`} aria-hidden="true" />;
}
