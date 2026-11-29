import { BadgeCheck, Building2, FileCheck2, FileText, History, Home, KeyRound, ListTree, Share2, Users, type LucideIcon } from 'lucide-react';
import type { VaultRole } from '@eduvault/shared';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
}

export const NAVIGATION: Record<VaultRole, NavItem[]> = {
  STUDENT: [
    { to: '/dashboard', label: 'My documents', icon: FileText },
    { to: '/dashboard/sharing', label: 'Sharing history', icon: Share2 },
  ],
  ISSUER: [
    { to: '/dashboard', label: 'Overview', icon: Home },
    { to: '/dashboard/students', label: 'Students', icon: Users },
    { to: '/dashboard/marksheets', label: 'Marksheets', icon: FileCheck2 },
    { to: '/dashboard/signing-key', label: 'Signing key', icon: KeyRound },
  ],
  ADMIN: [
    { to: '/dashboard', label: 'Overview', icon: Home },
    { to: '/dashboard/institutions', label: 'Institutions', icon: Building2 },
    { to: '/dashboard/key-certificates', label: 'Key certificates', icon: BadgeCheck },
    { to: '/dashboard/log', label: 'Public log', icon: ListTree },
    { to: '/dashboard/accounts', label: 'Accounts', icon: Users },
    { to: '/dashboard/activity', label: 'Activity', icon: History },
  ],
};
