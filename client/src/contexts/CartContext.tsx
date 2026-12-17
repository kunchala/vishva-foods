// =============================================================
// VISHVA FOODS — Cart Context (PICKUP ONLY)
// Persisted to localStorage. Money is computed in integer cents
// with the same rounding as the server (server/lib/pricing.ts), so
// the total shown is exactly the total charged. Saved carts from
// older versions (delivery fees, bad quantities) are sanitized on
// load. The server can tell the cart to drop sold-out dishes or
// refresh prices (removeMany / syncPrices).
// =============================================================
import React, { createContext, useContext, useEffect, useReducer } from "react";
import type { MenuItem as MenuItemType } from "@/lib/menuData";
import type { MenuItem } from "@/lib/supabase";

export interface CartItem {
  item: MenuItem | MenuItemType;
  qty: number;
}

export type FulfillmentType = "pickup";

interface CartState {
  items: CartItem[];
  fulfillment: FulfillmentType;
}

type CartAction =
  | { type: "ADD_ITEM"; item: MenuItem | MenuItemType }
  | { type: "REMOVE_ITEM"; id: string }
  | { type: "REMOVE_MANY"; ids: string[] }
  | { type: "SYNC_PRICES"; prices: Record<string, number> }
  | { type: "SET_QTY"; id: string; qty: number }
  | { type: "CLEAR" };

export const TAX_RATE = 0.085; // must match server/lib/config.ts
export const MAX_QTY_PER_ITEM = 50; // must match server/lib/config.ts
const STORAGE_KEY = "vishva_cart";

const clampQty = (q: number) => Math.min(MAX_QTY_PER_ITEM, Math.max(0, Math.floor(q)));

function cartReducer(state: CartState, action: CartAction): CartState {
  switch (action.type) {
    case "ADD_ITEM": {
      const existing = state.items.find((ci) => ci.item.id === action.item.id);
      if (existing) {
        return {
          ...state,
          items: state.items.map((ci) =>
            ci.item.id === action.item.id ? { ...ci, qty: clampQty(ci.qty + 1) } : ci
          ),
        };
      }
      return { ...state, items: [...state.items, { item: action.item, qty: 1 }] };
    }
    case "REMOVE_ITEM":
      return { ...state, items: state.items.filter((ci) => ci.item.id !== action.id) };
    case "REMOVE_MANY": {
      const drop = new Set(action.ids);
      return { ...state, items: state.items.filter((ci) => !drop.has(ci.item.id)) };
    }
    case "SYNC_PRICES":
      return {
        ...state,
        items: state.items.map((ci) =>
          typeof action.prices[ci.item.id] === "number"
            ? { ...ci, item: { ...ci.item, price: action.prices[ci.item.id] } }
            : ci
        ),
      };
    case "SET_QTY": {
      const qty = clampQty(action.qty);
      if (qty <= 0) return { ...state, items: state.items.filter((ci) => ci.item.id !== action.id) };
      return { ...state, items: state.items.map((ci) => (ci.item.id === action.id ? { ...ci, qty } : ci)) };
    }
    case "CLEAR":
      return { ...state, items: [] };
    default:
      return state;
  }
}

const initialState: CartState = { items: [], fulfillment: "pickup" };

/** Accept only well-formed cart lines from storage; drop everything else (old delivery fields etc.). */
function sanitize(raw: unknown): CartState {
  const items: CartItem[] = [];
  const list = (raw as { items?: unknown })?.items;
  if (Array.isArray(list)) {
    for (const ci of list) {
      const item = (ci as CartItem)?.item;
      const qty = clampQty(Number((ci as CartItem)?.qty));
      if (
        item &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        typeof item.price === "number" &&
        Number.isFinite(item.price) &&
        item.price > 0 &&
        qty >= 1 &&
        !items.some((x) => x.item.id === item.id)
      ) {
        items.push({ item, qty });
      }
    }
  }
  return { items, fulfillment: "pickup" };
}

function loadFromStorage(): CartState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return sanitize(JSON.parse(raw));
  } catch {}
  return initialState;
}

interface CartContextValue extends CartState {
  addItem: (item: MenuItem) => void;
  removeItem: (id: string) => void;
  removeMany: (ids: string[]) => void;
  syncPrices: (prices: Record<string, number>) => void;
  setQty: (id: string, qty: number) => void;
  clearCart: () => void;
  subtotal: number;
  tax: number;
  total: number;
  itemCount: number;
}

const CartContext = createContext<CartContextValue | null>(null);

export function CartProvider({ children }: { children: React.ReactNode }) {
  const [state, dispatch] = useReducer(cartReducer, undefined, loadFromStorage);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {}
  }, [state]);

  // Integer-cent math, identical to the server.
  const subtotalCents = state.items.reduce((sum, ci) => sum + Math.round(ci.item.price * 100) * ci.qty, 0);
  const taxCents = Math.round(subtotalCents * TAX_RATE);
  const subtotal = subtotalCents / 100;
  const tax = taxCents / 100;
  const total = (subtotalCents + taxCents) / 100;
  const itemCount = state.items.reduce((sum, ci) => sum + ci.qty, 0);

  const value: CartContextValue = {
    ...state,
    addItem: (item) => dispatch({ type: "ADD_ITEM", item }),
    removeItem: (id) => dispatch({ type: "REMOVE_ITEM", id }),
    removeMany: (ids) => dispatch({ type: "REMOVE_MANY", ids }),
    syncPrices: (prices) => dispatch({ type: "SYNC_PRICES", prices }),
    setQty: (id, qty) => dispatch({ type: "SET_QTY", id, qty }),
    clearCart: () => dispatch({ type: "CLEAR" }),
    subtotal,
    tax,
    total,
    itemCount,
  };

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error("useCart must be used within CartProvider");
  return ctx;
}
