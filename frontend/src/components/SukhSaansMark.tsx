interface SukhSaansMarkProps {
  size?: number;
  className?: string;
}

export default function SukhSaansMark({ size = 20, className }: SukhSaansMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 3V11" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <path
        d="M12 9.5C12 9.5 10.2 8.5 8.5 8.5C5.8 8.5 4 11 4 14.5C4 17.5 5.6 19.5 7.8 19.5C9.4 19.5 10.5 18.2 10.5 16.5V12.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M12 9.5C12 9.5 13.8 8.5 15.5 8.5C18.2 8.5 20 11 20 14.5C20 17.5 18.4 19.5 16.2 19.5C14.6 19.5 13.5 18.2 13.5 16.5V12.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
