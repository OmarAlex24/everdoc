/** Filter controls shared by the explorer islands, composed from coss Input and Select. */
import { SearchIcon } from "lucide-react";
import { Input } from "../components/ui/input.js";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../components/ui/select.js";
import { cn } from "../lib/utils.js";

export function SearchInput({ value, onChange, placeholder, label, className }: { value: string; onChange: (value: string) => void; placeholder: string; label: string; className?: string }) {
  return (
    <div className={cn("relative", className)}>
      <SearchIcon aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 z-10 size-4 -translate-y-1/2 text-muted-foreground/72" />
      <Input type="search" className="*:data-[slot=input]:ps-9" placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} aria-label={label} />
    </div>
  );
}

export function FilterSelect({ value, onChange, items, label, className }: { value: string; onChange: (value: string) => void; items: Array<{ value: string; label: string }>; label: string; className?: string }) {
  return (
    <Select items={items} value={value} onValueChange={(next) => onChange(String(next ?? items[0]?.value ?? ""))}>
      <SelectTrigger size="sm" className={cn("w-full sm:w-44", className)} aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
