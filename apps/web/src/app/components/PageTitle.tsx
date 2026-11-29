import { forwardRef, type ComponentPropsWithoutRef } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@nerkhbaan/ui/app/components/ui/utils';

type Props = ComponentPropsWithoutRef<'h1'> & {
  icon: LucideIcon;
  iconClassName?: string;
};

export const PageTitle = forwardRef<HTMLHeadingElement, Props>(function PageTitle(
  { children, icon: Icon, iconClassName = 'text-[#90691B] dark:text-[#E2C05A]', className = '', ...props }, ref,
) {
  return (
    <h1 {...props} ref={ref} className={cn('text-2xl font-bold tracking-tight sm:text-3xl', className)}>
      <span dir="ltr" className="inline-flex max-w-full items-center gap-2.5 align-middle">
        <Icon aria-hidden="true" className={`size-6 shrink-0 ${iconClassName}`} />
        <span dir="auto">{children}</span>
      </span>
    </h1>
  );
});
