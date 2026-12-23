"use client";

import { useEffect } from "react";
import { markLeadSeen } from "./seen-leads";

export function MarkLeadSeen({ id }: { id: string }) {
  useEffect(() => markLeadSeen(id), [id]);
  return null;
}
