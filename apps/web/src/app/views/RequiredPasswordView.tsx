import { PageTitle } from '../components/PageTitle';
import { PageBackButton } from '../components/PageBackButton';
import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Lock } from 'lucide-react';
import { toast } from 'sonner';
import { Card } from '@nerkhbaan/ui/app/components/ui/card';
import { Input } from '@nerkhbaan/ui/app/components/ui/input';
import { Button } from '@nerkhbaan/ui/app/components/ui/button';
import { api } from '../services/api';
import { useAppContext } from '../context/AppContext';

export function RequiredPasswordView() {
  const navigate = useNavigate();
  const { language, logout } = useAppContext();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [saving, setSaving] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (newPassword.length < 10 || newPassword.length > 128 || !/[a-z]/.test(newPassword) || !/[A-Z]/.test(newPassword) || !/[0-9]/.test(newPassword) || newPassword !== confirmation) {
      toast.error(language === 'fa' ? 'رمز جدید معتبر نیست یا تکرار آن یکسان نیست.' : 'New password is invalid or confirmation does not match.');
      return;
    }
    setSaving(true);
    try {
      await api.auth.changePassword({ current_password: currentPassword, new_password: newPassword });
      await logout();
      navigate('/auth', { replace: true });
      toast.success(language === 'fa' ? 'رمز عوض شد. دوباره وارد شوید.' : 'Password changed. Sign in again.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Password change failed');
    } finally {
      setSaving(false);
    }
  };

  const passwordToggleLabels = {
    show: language === 'fa' ? 'نمایش رمز عبور' : 'Show password',
    hide: language === 'fa' ? 'پنهان کردن رمز عبور' : 'Hide password',
  };

  return (
    <main className="flex min-h-dvh items-center justify-center overflow-y-auto bg-[#060606] p-6">
      <Card className="w-full max-w-md space-y-5 border-[#D4AF37]/30 p-6">
        <PageBackButton />
        <div className="flex items-center gap-3">
          <div>
            <PageTitle icon={Lock} className="text-xl font-bold text-white">{language === 'fa' ? 'تغییر رمز الزامی' : 'Password change required'}</PageTitle>
            <p className="mt-1 text-sm text-slate-400">{language === 'fa' ? 'پیش از ادامه، رمز موقت را عوض کنید.' : 'Change the temporary password before continuing.'}</p>
          </div>
        </div>
        <form onSubmit={submit} className="space-y-3">
          <Input name="current-password" autoComplete="current-password" type="password" passwordToggleLabels={passwordToggleLabels} value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} placeholder={language === 'fa' ? 'رمز فعلی' : 'Current password'} required />
          <p className="text-sm">{language === 'fa' ? 'رمز جدید: ۱۰ تا ۱۲۸ کاراکتر، حرف کوچک، بزرگ و عدد.' : 'New password: 10–128 characters, lower case, upper case and a digit.'}</p>
          <Input name="new-password" aria-label={language === 'fa' ? 'رمز جدید' : 'New password'} autoComplete="new-password" type="password" passwordToggleLabels={passwordToggleLabels} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} placeholder={language === 'fa' ? 'رمز جدید' : 'New password'} minLength={10} maxLength={128} required />
          <Input name="confirm-password" aria-label={language === 'fa' ? 'تکرار رمز جدید' : 'Confirm new password'} autoComplete="new-password" type="password" passwordToggleLabels={passwordToggleLabels} value={confirmation} onChange={(event) => setConfirmation(event.target.value)} placeholder={language === 'fa' ? 'تکرار رمز جدید' : 'Confirm new password'} minLength={10} maxLength={128} required />
          <Button type="submit" disabled={saving} className="w-full bg-[#D4AF37] text-black">{saving ? '...' : language === 'fa' ? 'تغییر رمز' : 'Change password'}</Button>
        </form>
      </Card>
    </main>
  );
}
