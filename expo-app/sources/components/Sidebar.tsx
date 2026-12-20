import * as React from 'react';
import {
  View, Text, TouchableOpacity, ScrollView,
  StyleSheet,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter, usePathname, useGlobalSearchParams } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import {
  WalletIcon, MarketIcon, TokensIcon, SettingsIcon, CloseIcon,
  OrderIcon, DataIcon, SendIcon, SearchIcon, BlocksIcon, NetworkIcon, DeviceIcon,
  BellIcon,
} from './Icons';
import LanguageSwitcher from './LanguageSwitcher';
import { useTranslation } from 'react-i18next';
import { httpService } from '@/services/http';
import { useSystemNotifications } from '@/lib/useSystemNotifications';

interface NavItem {
  label: string;
  key: string;
  icon: React.FC<{ size?: number; color?: string }>;
  route: string;
  view?: string;
  badge?: number;
}

interface NavSection {
  titleKey: string;
  items: NavItem[];
}

interface SidebarProps {
  visible: boolean;
  onClose: () => void;
  persistent?: boolean;
}

const SIDEBAR_WIDTH = 260;

function NavItemRow({ item, onPress, isActive }: { item: NavItem; onPress: () => void; isActive: boolean }) {
  const { theme } = useUnistyles();
  const Icon = item.icon;
  return (
    <TouchableOpacity
      style={[s.navItem, isActive && { backgroundColor: theme.colors.primarySoft }]}
      onPress={onPress}
      activeOpacity={0.6}
      accessibilityRole="button"
      accessibilityState={{ selected: isActive }}
      accessibilityLabel={item.label}
    >
      {isActive && <View style={[s.activeDot, { backgroundColor: theme.colors.primary }]} />}
      <Icon size={18} color={isActive ? theme.colors.primary : theme.colors.text.secondary} />
      <Text style={[s.navLabel, { color: isActive ? theme.colors.primary : theme.colors.text.secondary }, isActive && { fontWeight: '600' }]}>
        {item.label}
      </Text>
      {!!item.badge && item.badge > 0 && (
        <View style={[s.navBadge, { backgroundColor: theme.colors.primary }]} testID={`nav-badge-${item.key}`}>
          <Text style={s.navBadgeText}>{item.badge > 99 ? '99+' : item.badge}</Text>
        </View>
      )}
    </TouchableOpacity>
  );
}

export default function Sidebar({ visible, onClose, persistent }: SidebarProps) {
  const { theme } = useUnistyles();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const pathname = usePathname();
  const { t } = useTranslation();
  // Testnet mode brands the title "bigT in Test" so test builds are obvious.
  const isTestnet = httpService.getUseTestnet();
  const { unread: unreadNotices } = useSystemNotifications();

  const navSections: NavSection[] = [
    {
      titleKey: 'sidebar.home',
      items: [
        { label: t('sidebar.payment'), key: 'payment', icon: SendIcon, route: '/home/payment' },
        { label: t('sidebar.balance'), key: 'balance', icon: DataIcon, route: '/balance' },
        { label: t('sidebar.tokens'), key: 'tokens', icon: TokensIcon, route: '/tokens' },
        { label: t('sidebar.keys'), key: 'keys', icon: WalletIcon, route: '/home/keys' },
        { label: t('sidebar.settings'), key: 'settings', icon: SettingsIcon, route: '/settings' },
        { label: t('notifications.title'), key: 'notifications', icon: BellIcon, route: '/notifications', badge: unreadNotices },
      ],
    },
    {
      titleKey: 'sidebar.trade',
      items: [
        { label: t('trade.title'), key: 'spotTrade', icon: MarketIcon, route: '/trade' },
        { label: t('predict.title'), key: 'predict', icon: MarketIcon, route: '/predict' },
        { label: t('p2p.title'), key: 'p2p', icon: SendIcon, route: '/p2p' },
        { label: t('device.title'), key: 'device', icon: DeviceIcon, route: '/device' },
        { label: t('sidebar.buy'), key: 'buy', icon: MarketIcon, route: '/buy' },
        { label: t('bigBuy.title'), key: 'bigBuy', icon: WalletIcon, route: '/buy-big' },
        { label: t('sidebar.sell'), key: 'sell', icon: MarketIcon, route: '/sell' },
        { label: t('order.myOrders'), key: 'order', icon: OrderIcon, route: '/order' },
        { label: t('sidebar.portfolio'), key: 'dashboard', icon: DataIcon, route: '/dashboard' },
        { label: t('sidebar.deposit'), key: 'deposit', icon: WalletIcon, route: '/deposit' },
        { label: t('extAsset.instantTitle'), key: 'usdDeposit', icon: WalletIcon, route: '/usd-deposit' },
        { label: t('sidebar.withdraw'), key: 'withdraw', icon: SendIcon, route: '/withdraw' },
      ],
    },
    {
      titleKey: 'sidebar.network',
      items: [
        // Ethereum sits with the other chain tools, right under NETWORK.
        { label: t('sidebar.ethereum'), key: 'ethereum', icon: NetworkIcon, route: '/ethereum' },
        { label: t('bigBridge.title'), key: 'bigBridge', icon: NetworkIcon, route: '/big-bridge' },
        { label: t('extAsset.title'), key: 'externalAsset', icon: NetworkIcon, route: '/external-asset' },
        { label: t('sidebar.chains'), key: 'chains', icon: NetworkIcon, route: '/network' },
        { label: t('sidebar.addressBalance'), key: 'addressBalance', icon: SearchIcon, route: '/public-balance' },
        { label: t('sidebar.blocks'), key: 'blocks', icon: BlocksIcon, route: '/blocks' },
      ],
    },
  ];

  const { view } = useGlobalSearchParams<{ view?: string }>();

  const isActive = (route: string, itemView?: string) => {
    if (itemView) return pathname === route && view === itemView;
    return pathname?.startsWith(route) ?? false;
  };

  const navigate = (route: string, itemView?: string) => {
    if (itemView) {
      router.navigate({ pathname: route as any, params: { view: itemView } } as any);
    } else {
      router.navigate(route as any);
    }
    if (!persistent) onClose();
  };

  const renderContent = () => (
    <>
      <View style={[s.sidebarHeader, { borderBottomColor: theme.colors.border }]}>
        <TouchableOpacity onPress={() => navigate('/')} accessibilityRole="button" accessibilityLabel={t('sidebar.home')} testID="sidebar-brand">
          <Text style={[s.logoText, { color: theme.colors.text.primary }]}>{t(isTestnet ? 'sidebar.bigtTest' : 'sidebar.bigt')}</Text>
        </TouchableOpacity>
        {!persistent && (
          <TouchableOpacity onPress={onClose} style={s.closeBtn} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button" accessibilityLabel={t('common.cancel')}>
            <CloseIcon size={20} color={theme.colors.text.secondary} />
          </TouchableOpacity>
        )}
      </View>

      <ScrollView style={s.navScroll} showsVerticalScrollIndicator={false}>
        {navSections.map((section) => (
          <View key={section.titleKey || section.items[0].key} style={s.section}>
            {section.titleKey ? (
              <Text style={[s.sectionTitle, { color: theme.colors.text.secondary }]}>{t(section.titleKey)}</Text>
            ) : null}
            {section.items.map((item) => (
              <NavItemRow
                key={item.key}
                item={item}
                isActive={isActive(item.route, item.view)}
                onPress={() => navigate(item.route, item.view)}
              />
            ))}
          </View>
        ))}
      </ScrollView>

      <View style={[s.footer, { borderTopColor: theme.colors.border }]}>
        <View style={s.langRow}><LanguageSwitcher /></View>
      </View>
    </>
  );

  if (persistent) {
    return (
      <View testID="sidebar" style={[s.persistent, { backgroundColor: theme.colors.groupped.surface, borderRightColor: theme.colors.border, paddingTop: insets.top }]}>
        {renderContent()}
      </View>
    );
  }

  if (!visible) return null;

  return (
    <>
      <View style={s.overlay}>
        <TouchableOpacity style={StyleSheet.absoluteFill} onPress={onClose} activeOpacity={1} />
      </View>
      <View testID="sidebar" style={[s.overlaySidebar, { backgroundColor: theme.colors.groupped.surface, borderRightColor: theme.colors.border, paddingTop: insets.top }]}>
        {renderContent()}
      </View>
    </>
  );
}

const s = StyleSheet.create({
  overlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.4)', zIndex: 998 },
  overlaySidebar: {
    position: 'absolute', top: 0, left: 0, bottom: 0, width: SIDEBAR_WIDTH, zIndex: 999,
    borderRightWidth: 1,
  },
  persistent: {
    width: SIDEBAR_WIDTH, borderRightWidth: 1,
  },
  sidebarHeader: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingHorizontal: 20, paddingVertical: 14, borderBottomWidth: 1,
  },
  logoText: { fontSize: 22, fontWeight: '800', letterSpacing: -0.5 },
  closeBtn: { padding: 6 },
  navScroll: { flex: 1, paddingVertical: 8 },
  section: { marginBottom: 4 },
  sectionTitle: {
    fontSize: 11, fontWeight: '700', letterSpacing: 0.8,
    paddingHorizontal: 20, paddingVertical: 10, paddingTop: 14,
    textTransform: 'uppercase',
  },
  navItem: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 20, paddingVertical: 10, marginHorizontal: 8,
    marginVertical: 1, borderRadius: 8, gap: 12, overflow: 'hidden',
  },
  activeDot: {
    position: 'absolute', left: 0, top: 4, bottom: 4, width: 3,
    borderTopRightRadius: 2, borderBottomRightRadius: 2,
  },
  navLabel: { flex: 1, fontSize: 14, fontWeight: '500' },
  navBadge: { minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 6, alignItems: 'center', justifyContent: 'center' },
  navBadgeText: { color: '#FFFFFF', fontSize: 10, fontWeight: '700' },
  footer: {
    borderTopWidth: 1, paddingVertical: 10, paddingHorizontal: 16,
  },
  langRow: { marginBottom: 6 },
  settingsRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingVertical: 6, paddingHorizontal: 4,
  },
  settingsText: { fontSize: 13, fontWeight: '500' },
});
