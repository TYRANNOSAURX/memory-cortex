import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

function IconFrame({ children, ...props }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      {children}
    </svg>
  );
}

export function CortexIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="m12 2.8 7.7 4.45v8.9L12 20.6l-7.7-4.45v-8.9L12 2.8Z" />
      <path d="M8.2 9.2 12 7l3.8 2.2v4.4L12 15.8l-3.8-2.2V9.2Z" />
      <path d="M12 7V2.8M15.8 9.2l3.9-1.95M15.8 13.6l3.9 2.55M8.2 13.6l-3.9 2.55M8.2 9.2 4.3 7.25M12 15.8v4.8" />
    </IconFrame>
  );
}

export function OverviewIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
      <rect x="14" y="14" width="7" height="7" rx="1" />
    </IconFrame>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m16 16 4.2 4.2" />
    </IconFrame>
  );
}

export function SourcesIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5" />
      <path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" />
    </IconFrame>
  );
}

export function BackupIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M4 7.5h16v12H4z" />
      <path d="M7 4.5h10M8 11h8M9 15h6" />
    </IconFrame>
  );
}

export function HealthIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M3 12h4l2-5 4 10 2-5h6" />
    </IconFrame>
  );
}

export function ShieldIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M12 3 5 6v5c0 4.7 2.8 8 7 10 4.2-2 7-5.3 7-10V6l-7-3Z" />
      <path d="m9 12 2 2 4-4" />
    </IconFrame>
  );
}

export function MenuIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </IconFrame>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="m6 6 12 12M18 6 6 18" />
    </IconFrame>
  );
}

export function ChevronIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="m8 10 4 4 4-4" />
    </IconFrame>
  );
}
