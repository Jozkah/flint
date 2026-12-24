import { useMediaQuery } from '@/hooks/useMediaQuery'

/** A phone held upright. Same width as Tailwind's `max-sm:`. */
export const PHONE_QUERY = '(max-width: 639px)'

/**
 * Whether the window is phone-size. A phone gets fewer controls, not smaller
 * ones: one row where a desktop has three, the rest behind one menu or sheet.
 */
export const usePhoneLayout = () => useMediaQuery(PHONE_QUERY)
