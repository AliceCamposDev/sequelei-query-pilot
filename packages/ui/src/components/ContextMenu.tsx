import { useEffect, useRef } from 'react';

export interface ContextMenuItem {
  action: () => void;
  disabled?: boolean;
  id: string;
  label: string;
}

export interface ContextMenuProps {
  isOpen: boolean;
  items: ContextMenuItem[];
  onClose: () => void;
  position: { x: number; y: number };
  title?: string | undefined;
}

export function ContextMenu({ isOpen, items, onClose, position, title }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!isOpen) return;

    // Foca o primeiro item habilitado ao abrir
    const firstEnabledIndex = items.findIndex((item) => !item.disabled);
    if (firstEnabledIndex >= 0) {
      itemRefs.current[firstEnabledIndex]?.focus();
    }

    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onClose();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };

    document.addEventListener('pointerdown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('pointerdown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, items, onClose]);

  if (!isOpen || items.length === 0) return null;

  const findNextEnabledIndex = (start: number, step: 1 | -1): number => {
    for (let offset = 1; offset <= items.length; offset += 1) {
      const candidate = (start + step * offset + items.length) % items.length;
      if (!items[candidate]?.disabled) {
        return candidate;
      }
    }
    return start;
  };

  const handleItemKeyDown = (event: React.KeyboardEvent, index: number) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      itemRefs.current[findNextEnabledIndex(index, 1)]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      itemRefs.current[findNextEnabledIndex(index, -1)]?.focus();
    }
  };

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
  const estimatedWidth = 220;
  const estimatedHeight = Math.min(360, items.length * 36 + 16);
  const clampedLeft = Math.max(
    8,
    Math.min(position.x, Math.max(8, viewportWidth - estimatedWidth)),
  );
  const clampedTop = Math.max(
    8,
    Math.min(position.y, Math.max(8, viewportHeight - estimatedHeight)),
  );

  return (
    <div
      ref={menuRef}
      className="context-menu"
      role="menu"
      aria-label={title ?? 'Menu de contexto'}
      style={{ left: clampedLeft, top: clampedTop }}
    >
      {items.map((item, index) => (
        <button
          key={item.id}
          ref={(element) => {
            itemRefs.current[index] = element;
          }}
          type="button"
          role="menuitem"
          className="context-menu-item"
          disabled={item.disabled}
          onClick={() => {
            item.action();
            onClose();
          }}
          onKeyDown={(event) => handleItemKeyDown(event, index)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
