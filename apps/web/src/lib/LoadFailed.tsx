"use client";
/**
 * The one card an owner page shows when its data did not load: the reason in plain words (failureText, so a server
 * that did not answer is not blamed on the person's connection) and, when the page can ask again, the same styled
 * "Try again" button everywhere.
 */
import type { ReactNode } from "react";
import { Button, Oops } from "@mizuhiki/ui";

export function LoadFailed({
  children,
  onRetry,
  title = "Not loaded",
}: {
  children: ReactNode;
  onRetry?: (() => unknown) | undefined;
  title?: string | undefined;
}) {
  return (
    <Oops
      title={title}
      action={
        onRetry ? (
          <Button variant="line" size="sm" icon="refresh" onClick={() => void onRetry()}>
            Try again
          </Button>
        ) : undefined
      }
    >
      {children}
    </Oops>
  );
}
