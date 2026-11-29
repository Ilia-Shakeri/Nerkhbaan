import { useEffect } from 'react';
import { Landmark } from 'lucide-react';
import { PageTitle } from '../components/PageTitle';
import { ReferenceRatesPanel } from '../components/ReferenceRatesPanel';
import { useAppContext } from '../context/AppContext';
import { subscribePricesConnection } from '../services/prices-connection';

export function ReferenceRatesView() {
  const { language } = useAppContext();
  useEffect(() => subscribePricesConnection({}), []);
  return (
    <div className="space-y-5">
      <PageTitle id="reference-rates-title" icon={Landmark} iconClassName="text-teal-700 dark:text-teal-300">
        {language === 'fa' ? 'نرخ‌های مرجع' : 'Reference rates'}
      </PageTitle>
      <ReferenceRatesPanel />
    </div>
  );
}
