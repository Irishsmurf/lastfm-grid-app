'use client';

import Link from 'next/link';
import { Button } from '@/components/ui/button';

export default function SharePageError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="min-h-screen bg-background pb-16 px-4">
      <div className="max-w-xl mx-auto pt-20 text-center">
        <h1 className="text-3xl font-bold mb-3">
          Temporarily unable to load shared grid
        </h1>
        <p className="text-muted-foreground mb-6">
          Something went wrong while retrieving this grid. Please try again in a
          moment.
        </p>
        <div className="flex justify-center gap-3">
          <Button onClick={() => reset()}>Try Again</Button>
          <Button variant="outline" asChild>
            <Link href="/">Make Your Own Grid</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
