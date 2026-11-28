import * as React from 'react';
import Svg, { Path, Circle, Rect, Line, type SvgProps } from 'react-native-svg';

type IconProps = SvgProps & { size?: number };

function makeIcon(path: string): React.FC<IconProps> {
  return ({ size = 22, color = 'currentColor', ...props }) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <Path d={path} />
    </Svg>
  );
}

export const MarketIcon = makeIcon('M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 100 4 2 2 0 000-4z');
export const MenuIcon = makeIcon('M4 6h16M4 12h16M4 18h16');
export const CloseIcon = makeIcon('M6 18L18 6M6 6l12 12');
export const WalletIcon = makeIcon('M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z');
export const SettingsIcon = makeIcon('M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z M15 12a3 3 0 11-6 0 3 3 0 016 0z');
export const TokensIcon = makeIcon('M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4');
export const GlobeIcon = makeIcon('M3 5h12M9 3v2m1.048 9.5A18.022 18.022 0 016.412 9m6.088 9h7M11 21l5-10 5 10M12.751 5C11.783 10.77 8.07 15.61 3 18.129');
export const NetworkIcon = makeIcon('M7.217 10.907a2.25 2.25 0 100 2.186m0-2.186c.18.324.283.696.283 1.093s-.103.77-.283 1.093m0-2.186l9.566-5.314m-9.566 7.5l9.566 5.314m0 0a2.25 2.25 0 103.935 2.186 2.25 2.25 0 00-3.935-2.186zm0-12.814a2.25 2.25 0 103.933-2.185 2.25 2.25 0 00-3.933 2.185z');
export const ChartIcon = makeIcon('M3 20h18M6 16V9m6 7V4m6 12v-5');
export const OrderIcon = makeIcon('M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4');
export const DataIcon = makeIcon('M4 7v10c0 2 1 3 3 3h10c2 0 3-1 3-3V7c0-2-1-3-3-3H7C5 4 4 5 4 7zm0 3h16M8 12h2m-2 3h2m-2 3h2');
export const SendIcon = makeIcon('M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z');
export const DeviceIcon = makeIcon('M7 2h10a2 2 0 012 2v16a2 2 0 01-2 2H7a2 2 0 01-2-2V4a2 2 0 012-2zm4 18h2');
export const QrScanIcon = makeIcon('M3 3h6v6H3zM15 3h6v6h-6zM3 15h6v6H3zM13 13h5v5h-5zM19 15h2v2h-2zM15 20h2v2h-2zM13 22h2v2h-2z');
export const SearchIcon = makeIcon('M11 19a8 8 0 100-16 8 8 0 000 16zM21 21l-4.35-4.35');
export const PlusIcon = makeIcon('M12 5v14M5 12h14');
export const MinusIcon = makeIcon('M5 12h14');
export const HomeIcon = makeIcon('M3 10.5L12 3l9 7.5M5 9.7V21h14V9.7M10 21v-6h4v6');
export const BellIcon = makeIcon('M18 8a6 6 0 10-12 0c0 7-3 8-3 8h18s-3-1-3-8M10 21h4');
export const SwapIcon = makeIcon('M7 4v12m0 0l-3-3m3 3l3-3M17 20V8m0 0l3 3m-3-3l-3 3');
export const BlocksIcon = makeIcon('M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5');
export const EyeIcon = makeIcon('M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z M15 12a3 3 0 11-6 0 3 3 0 016 0z');
export const EyeOffIcon = makeIcon('M17.94 17.94A10.07 10.07 0 0112 20C5 20 1 12 1 12a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24M1 1l22 22');

export const CopyIcon: React.FC<IconProps> = ({ size = 22, color = 'currentColor', ...props }) => (
  <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" {...props}>
    <Rect x={9} y={9} width={12} height={12} rx={2} />
    <Path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </Svg>
);

export const ChevronDownIcon = makeIcon('M6 9l6 6 6-6');
export const ExpandIcon = makeIcon('M9 3H3v6M15 3h6v6M9 21H3v-6M15 21h6v-6');

/** Question-mark in a circle — help / user-guide affordance. */
export const HelpIcon: React.FC<IconProps> = ({ size = 22, color = 'currentColor', ...props }) => (
  <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" {...props}>
    <Circle cx={12} cy={12} r={10} />
    <Path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
    <Path d="M12 17h.01" />
  </Svg>
);
