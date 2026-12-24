/** Packs the cards of the grid: every card takes as many small rows as it is tall, so short cards leave no gaps. */
const ROW_PX = 4; // grid-auto-rows in styles.css

function pack(cards: Iterable<HTMLElement>): void {
  // Read everything first, then write, so the browser lays out only once.
  const sizes = [...cards].map((card) => {
    const gap = card.parentElement ? parseFloat(getComputedStyle(card.parentElement).columnGap) || 0 : 0;
    return [card, card.offsetHeight, gap] as const;
  });
  for (const [card, height, gap] of sizes) if (height) card.style.gridRowEnd = `span ${Math.ceil((height + gap) / ROW_PX)}`;
}

const observer = new ResizeObserver((entries) => pack(entries.map((entry) => entry.target as HTMLElement)));

/** Call with the cards on screen after each redraw. */
export function packCards(cards: HTMLElement[]): void {
  observer.disconnect();
  pack(cards);
  for (const card of cards) observer.observe(card);
}
