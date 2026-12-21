import { ChevronLeft } from "lucide-react";

import { cn } from "@/lib/utils";

/** The pet movie flow's six steps, in order. */
export const PET_STEPS = ["Your pets", "The story", "Looks", "Storyboard", "Rendering", "Watch"];

export function StepHeader({
  step,
  name,
  onBack,
}: {
  step: number;
  name: string;
  onBack?: () => void;
}) {
  return (
    <div className="mb-5 flex items-center gap-3">
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          aria-label="Back"
          className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-card"
        >
          <ChevronLeft className="h-5 w-5" />
        </button>
      )}
      <div className="flex-1 space-y-1.5">
        <div className="text-xs tracking-wide text-muted-foreground">
          STEP {step} OF {PET_STEPS.length} · {name.toUpperCase()}
        </div>
        <div className="flex gap-1">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <div
              key={n}
              className={cn("h-1 flex-1 rounded-full", n <= step ? "bg-primary" : "bg-muted")}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
