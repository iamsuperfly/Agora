// Shareable bet slip image, SportyBet style, browser only.
// The image is drawn on a canvas in the browser, then downloaded
// or shared from the browser. It is never uploaded anywhere and
// never saved to Supabase: no image blob, no storage bucket, no
// image column. Supabase only stores the profile username and
// the show/hide toggle, and the bet and slip records themselves,
// never the generated image.
//
// Two versions, same renderer:
//   live: a slip still open, picks, odds, stake, potential payout.
//   final: a settled slip, each leg marked Won, Lost, Void or
//     still waiting, and the outcome of the whole slip at the top:
//     Won, Lost, Cashed out, Refunded, or Open.
// The username shows only when the user allows it. When it is
// hidden, the image shows no username at all, never the wallet
// address as a fallback. When no username is set, the caller
// passes a shortened wallet address instead.
//
// Colours are Gerda colours only: black #050505, yellow #ffd400,
// white #f5f5f0, green #22c55e for Yes and Won, amber #ffb300
// for No. Lost uses a plain red, so a lost leg cannot be
// mistaken for a won one.

export type SlipImageLegResult = 'pending' | 'won' | 'lost' | 'void';

export interface SlipImageLeg {
  question: string;
  side: string;
  odds: number | null;
  result?: SlipImageLegResult;
}

export type SlipImageOutcome =
  | 'open'
  | 'won'
  | 'lost'
  | 'cashed_out'
  | 'refunded';

export interface SlipImageData {
  legs: SlipImageLeg[];
  stakeUsdc: number;
  combinedOdds: number | null;
  payoutUsdc: number | null;
  // The share code, when the slip has one. A live slip that has
  // not been shared yet has no code, so the code line is left out.
  code?: string | null;
  // Finalised slips carry an outcome, live slips do not.
  outcome?: SlipImageOutcome;
  // The name to show on the image, or null for no name at all.
  displayName?: string | null;
  // Date shown on the slip, defaults to now.
  date?: Date;
}

const WIDTH = 1080;
const PAD = 48;
const BLACK = '#050505';
const YELLOW = '#ffd400';
const PAPER = '#f5f5f0';
const WHITE = '#ffffff';
const GREEN = '#22c55e';
const AMBER = '#ffb300';
const RED = '#c0392b';
const GREY = '#666666';
const LINE = '#dddddd';

function formatOdds(odds: number): string {
  return `${odds.toFixed(2)}x`;
}

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width <= maxWidth || !line) {
      line = next;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines.length > 0 ? lines : [''];
}

function outcomeLabel(outcome: SlipImageOutcome): string {
  if (outcome === 'won') return 'WON';
  if (outcome === 'lost') return 'LOST';
  if (outcome === 'cashed_out') return 'CASHED OUT';
  if (outcome === 'refunded') return 'REFUNDED';
  return 'OPEN';
}

function outcomeColor(outcome: SlipImageOutcome): string {
  if (outcome === 'won') return GREEN;
  if (outcome === 'lost') return RED;
  if (outcome === 'cashed_out') return AMBER;
  if (outcome === 'refunded') return GREY;
  return YELLOW;
}

function resultLabel(result: SlipImageLegResult): string {
  if (result === 'won') return 'WON';
  if (result === 'lost') return 'LOST';
  if (result === 'void') return 'VOID';
  return 'WAITING';
}

function resultColor(result: SlipImageLegResult): string {
  if (result === 'won') return GREEN;
  if (result === 'lost') return RED;
  if (result === 'void') return GREY;
  return AMBER;
}

// Draw the slip and return it as a PNG blob. Everything here
// runs in the browser, no network, no storage.
export async function drawSlipImage(data: SlipImageData): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not draw the slip image');

  const contentWidth = WIDTH - PAD * 2;
  const date = data.date ?? new Date();
  const dateText = date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  // First pass: wrap every leg question and work out the height,
  // so the canvas is exactly as tall as the slip needs.
  ctx.font = '700 34px Arial, sans-serif';
  const legLines = data.legs.map((leg) => wrapText(ctx, leg.question, contentWidth));
  const legHeight = (lines: string[]) => 28 + lines.length * 44 + 58;
  let height = 150;
  if (data.displayName) height += 44;
  if (data.code) height += 52;
  height += 24;
  for (const lines of legLines) height += legHeight(lines) + 16;
  height += 24;
  height += 44 + 44 + 44;
  if (data.outcome && data.outcome !== 'open') height += 64;
  // Spare room for the header, code and outcome gaps above the
  // totals, and for the footer lines below them.
  height += 160;
  canvas.height = height;

  // Background.
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, WIDTH, height);

  let y = 0;
  // Header, black, yellow AGORA mark.
  ctx.fillStyle = BLACK;
  ctx.fillRect(0, 0, WIDTH, 150);
  ctx.fillStyle = YELLOW;
  ctx.font = '800 64px Arial, sans-serif';
  ctx.textBaseline = 'top';
  ctx.fillText('AGORA', PAD, 36);
  ctx.fillStyle = PAPER;
  ctx.font = '400 28px Arial, sans-serif';
  ctx.fillText('Solana prediction market', PAD, 108);
  ctx.fillStyle = YELLOW;
  ctx.font = '700 30px Arial, sans-serif';
  const dateWidth = ctx.measureText(dateText).width;
  ctx.fillText(dateText, WIDTH - PAD - dateWidth, 108);
  y = 150;

  // Username, only when the user allows it.
  if (data.displayName) {
    y += 16;
    ctx.fillStyle = BLACK;
    ctx.font = '700 34px Arial, sans-serif';
    ctx.fillText(data.displayName, PAD, y);
    y += 44;
  }

  // Share code, when the slip has one.
  if (data.code) {
    y += 12;
    ctx.fillStyle = YELLOW;
    ctx.fillRect(PAD, y, contentWidth, 52);
    ctx.fillStyle = BLACK;
    ctx.font = '700 32px Arial, sans-serif';
    ctx.fillText(`Slip code: ${data.code}`, PAD + 20, y + 10);
    y += 52;
  }

  // Outcome banner, finalised slips only.
  if (data.outcome && data.outcome !== 'open') {
    y += 16;
    ctx.fillStyle = outcomeColor(data.outcome);
    ctx.fillRect(PAD, y, contentWidth, 64);
    ctx.fillStyle = data.outcome === 'cashed_out' ? BLACK : WHITE;
    ctx.font = '800 36px Arial, sans-serif';
    const label = outcomeLabel(data.outcome);
    const labelWidth = ctx.measureText(label).width;
    ctx.fillText(label, PAD + (contentWidth - labelWidth) / 2, y + 12);
    y += 64;
  }

  y += 24;
  // Legs, one block each: the placed bet, its pick, its odds,
  // and its result when the slip is settled.
  for (let i = 0; i < data.legs.length; i += 1) {
    const leg = data.legs[i];
    const lines = legLines[i];
    const blockTop = y;
    ctx.fillStyle = WHITE;
    ctx.fillRect(PAD, blockTop, contentWidth, legHeight(lines));
    ctx.strokeStyle = LINE;
    ctx.lineWidth = 2;
    ctx.strokeRect(PAD, blockTop, contentWidth, legHeight(lines));
    let ly = blockTop + 20;
    ctx.fillStyle = BLACK;
    ctx.font = '700 34px Arial, sans-serif';
    for (const line of lines) {
      ctx.fillText(line, PAD + 20, ly);
      ly += 44;
    }
    const pick = leg.odds !== null ? `${leg.side} at ${formatOdds(leg.odds)}` : leg.side;
    ctx.fillStyle = leg.side === 'Yes' ? '#166534' : '#7c4a00';
    ctx.font = '700 32px Arial, sans-serif';
    ctx.fillText(pick, PAD + 20, ly + 6);
    if (leg.result && leg.result !== 'pending') {
      const label = resultLabel(leg.result);
      ctx.font = '800 30px Arial, sans-serif';
      const labelWidth = ctx.measureText(label).width;
      ctx.fillStyle = resultColor(leg.result);
      ctx.fillRect(WIDTH - PAD - 20 - labelWidth - 24, ly - 2, labelWidth + 24, 44);
      ctx.fillStyle = WHITE;
      ctx.fillText(label, WIDTH - PAD - 20 - labelWidth - 12, ly + 6);
    }
    y = blockTop + legHeight(lines) + 16;
  }

  // Totals.
  y += 8;
  ctx.fillStyle = BLACK;
  ctx.font = '400 32px Arial, sans-serif';
  ctx.fillText(`Stake: ${data.stakeUsdc.toFixed(2)} USDC`, PAD, y);
  y += 44;
  if (data.combinedOdds !== null) {
    ctx.fillText(`Total odds: ${formatOdds(data.combinedOdds)}`, PAD, y);
    y += 44;
  }
  if (data.payoutUsdc !== null) {
    ctx.font = '800 36px Arial, sans-serif';
    const payoutText =
      data.outcome === 'won' || data.outcome === 'cashed_out'
        ? `You won ${data.payoutUsdc.toFixed(2)} USDC`
        : data.outcome === 'lost'
          ? 'You lost this slip'
          : `You could win ${data.payoutUsdc.toFixed(2)} USDC`;
    ctx.fillText(payoutText, PAD, y);
    y += 44;
  }

  // Footer.
  y += 24;
  ctx.fillStyle = GREY;
  ctx.font = '400 26px Arial, sans-serif';
  ctx.fillText('Data by CoinGecko API', PAD, y);
  ctx.fillText('agora-alpha-nine.vercel.app', PAD, y + 36);

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('Could not draw the slip image');
  return blob;
}

export type SlipImageShareResult = 'shared' | 'downloaded' | 'cancelled';

// Share the image with the system share sheet when the browser
// supports sharing files, otherwise download it. Either way the
// image never leaves the browser except to the place the user
// chooses to share it to.
export async function shareSlipImage(blob: Blob, filename: string): Promise<SlipImageShareResult> {
  const file = new File([blob], filename, { type: 'image/png' });
  const nav = navigator as Navigator & { canShare?: (data: { files: File[] }) => boolean; share?: (data: { files: File[] }) => Promise<void> };
  if (typeof nav.canShare === 'function' && typeof nav.share === 'function' && nav.canShare({ files: [file] })) {
    try {
      await nav.share({ files: [file] });
      return 'shared';
    } catch (e) {
      // The user closed the share sheet without sharing.
      if (e instanceof DOMException && e.name === 'AbortError') return 'cancelled';
      // Sharing failed for another reason, fall through to download.
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return 'downloaded';
}

export function slipImageFilename(code?: string | null): string {
  const safe = (code ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const stamp = new Date().toISOString().slice(0, 10);
  return safe ? `agora-slip-${safe}-${stamp}.png` : `agora-slip-${stamp}.png`;
}
