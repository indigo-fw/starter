import type { Notice } from './notices';

import { accountMailLocale } from '@/core/lib/email/account-locale';
import { escapeHtml } from '@/core/lib/email/template';

// Member notices are transactional and independent of the current request or chat language.
const messages = {
  en: {
    subject: 'Account security changed',
    warning:
      'If you did not make this change, reset your password and contact support immediately.',
    remember: 'A browser was remembered for 30 days.',
    enroll: 'An authenticator was set up.',
    disable: 'Two-step verification was turned off.',
    forget: 'Remembered browsers were removed.',
    rotate: 'Recovery codes were replaced.',
    recover: 'Account recovery was started.',
    addKey: 'A passkey was added.',
    removeKey: 'A passkey was removed.',
  },
  sk: {
    subject: 'Zmena zabezpečenia účtu',
    warning:
      'Ak ste túto zmenu neurobili vy, okamžite si obnovte heslo a kontaktujte podporu.',
    remember: 'Prehliadač sme si zapamätali na 30 dní.',
    enroll: 'Bola nastavená overovacia aplikácia.',
    disable: 'Dvojstupňové overenie bolo vypnuté.',
    forget: 'Zapamätané prehliadače boli odstránené.',
    rotate: 'Kódy na obnovenie boli nahradené novými.',
    recover: 'Začalo sa obnovenie účtu.',
    addKey: 'Bol pridaný prístupový kľúč.',
    removeKey: 'Bol odstránený prístupový kľúč.',
  },
  cs: {
    subject: 'Změna zabezpečení účtu',
    warning:
      'Pokud jste tuto změnu neprovedli vy, ihned si obnovte heslo a kontaktujte podporu.',
    remember: 'Prohlížeč jsme si zapamatovali na 30 dní.',
    enroll: 'Byla nastavena ověřovací aplikace.',
    disable: 'Dvoufázové ověření bylo vypnuto.',
    forget: 'Zapamatované prohlížeče byly odebrány.',
    rotate: 'Kódy pro obnovení byly nahrazeny novými.',
    recover: 'Začalo obnovení účtu.',
    addKey: 'Byl přidán přístupový klíč.',
    removeKey: 'Byl odebrán přístupový klíč.',
  },
  de: {
    subject: 'Sicherheitseinstellungen geändert',
    warning:
      'Falls Sie diese Änderung nicht vorgenommen haben, setzen Sie sofort Ihr Passwort zurück und kontaktieren Sie den Support.',
    remember: 'Ein Browser wurde für 30 Tage als vertrauenswürdig gespeichert.',
    enroll: 'Eine Authenticator-App wurde eingerichtet.',
    disable: 'Die Bestätigung in zwei Schritten wurde deaktiviert.',
    forget: 'Gespeicherte Browser wurden entfernt.',
    rotate: 'Die Wiederherstellungscodes wurden ersetzt.',
    recover: 'Die Kontowiederherstellung wurde gestartet.',
    addKey: 'Ein Passkey wurde hinzugefügt.',
    removeKey: 'Ein Passkey wurde entfernt.',
  },
  es: {
    subject: 'Cambios en la seguridad de tu cuenta',
    warning:
      'Si no hiciste este cambio, restablece tu contraseña y contacta con soporte de inmediato.',
    remember: 'Se ha guardado un navegador de confianza durante 30 días.',
    enroll: 'Se ha configurado una aplicación de autenticación.',
    disable: 'Se ha desactivado la verificación en dos pasos.',
    forget: 'Se han eliminado los navegadores de confianza.',
    rotate: 'Se han sustituido los códigos de recuperación.',
    recover: 'Se ha iniciado la recuperación de la cuenta.',
    addKey: 'Se ha añadido una llave de acceso.',
    removeKey: 'Se ha eliminado una llave de acceso.',
  },
  fr: {
    subject: 'Modification de la sécurité du compte',
    warning:
      "Si vous n'êtes pas à l'origine de ce changement, réinitialisez votre mot de passe et contactez immédiatement l'assistance.",
    remember: 'Un navigateur a été mémorisé pour 30 jours.',
    enroll: "Une application d'authentification a été configurée.",
    disable: 'La validation en deux étapes a été désactivée.',
    forget: 'Les navigateurs mémorisés ont été supprimés.',
    rotate: 'Les codes de récupération ont été remplacés.',
    recover: 'La récupération du compte a commencé.',
    addKey: "Une clé d'accès a été ajoutée.",
    removeKey: "Une clé d'accès a été supprimée.",
  },
  it: {
    subject: "Modifica alla sicurezza dell'account",
    warning:
      "Se non hai apportato questa modifica, reimposta la password e contatta subito l'assistenza.",
    remember: 'Un browser è stato memorizzato per 30 giorni.',
    enroll: "È stata configurata un'app di autenticazione.",
    disable: 'La verifica in due passaggi è stata disattivata.',
    forget: 'I browser memorizzati sono stati rimossi.',
    rotate: 'I codici di recupero sono stati sostituiti.',
    recover: "È stato avviato il recupero dell'account.",
    addKey: 'È stata aggiunta una passkey.',
    removeKey: 'È stata rimossa una passkey.',
  },
  pt: {
    subject: 'Alteração na segurança da conta',
    warning:
      'Se não fez esta alteração, redefina a sua palavra-passe e contacte o suporte imediatamente.',
    remember: 'O navegador foi memorizado por 30 dias.',
    enroll: 'Foi configurada uma aplicação de autenticação.',
    disable: 'A verificação em dois passos foi desativada.',
    forget: 'Os navegadores memorizados foram removidos.',
    rotate: 'Os códigos de recuperação foram substituídos.',
    recover: 'A recuperação da conta foi iniciada.',
    addKey: 'Foi adicionada uma chave de acesso.',
    removeKey: 'Foi removida uma chave de acesso.',
  },
  nl: {
    subject: 'Accountbeveiliging gewijzigd',
    warning:
      'Als je deze wijziging niet zelf hebt aangebracht, stel dan je wachtwoord opnieuw in en neem onmiddellijk contact op met de klantenservice.',
    remember: 'Een browser is voor 30 dagen onthouden.',
    enroll: 'Er is een verificatie-app ingesteld.',
    disable: 'Verificatie in twee stappen is uitgeschakeld.',
    forget: 'De onthouden browsers zijn verwijderd.',
    rotate: 'De herstelcodes zijn vervangen.',
    recover: 'Het accountherstel is gestart.',
    addKey: 'Er is een toegangssleutel toegevoegd.',
    removeKey: 'Er is een toegangssleutel verwijderd.',
  },
  pl: {
    subject: 'Zmiana zabezpieczeń konta',
    warning:
      'Jeśli to nie Ty, natychmiast zresetuj hasło i skontaktuj się z pomocą techniczną.',
    remember: 'Zapamiętano przeglądarkę na 30 dni.',
    enroll: 'Skonfigurowano aplikację uwierzytelniającą.',
    disable: 'Wyłączono weryfikację dwuetapową.',
    forget: 'Usunięto zapamiętane przeglądarki.',
    rotate: 'Zastąpiono kody odzyskiwania nowymi.',
    recover: 'Rozpoczęto odzyskiwanie konta.',
    addKey: 'Dodano klucz dostępu.',
    removeKey: 'Usunięto klucz dostępu.',
  },
  tr: {
    subject: 'Hesap güvenliği değişti',
    warning:
      'Bu değişikliği siz yapmadıysanız hemen şifrenizi sıfırlayın ve destek ekibiyle iletişime geçin.',
    remember: 'Bir tarayıcı 30 gün boyunca hatırlanacak.',
    enroll: 'Bir kimlik doğrulama uygulaması kuruldu.',
    disable: 'İki adımlı doğrulama kapatıldı.',
    forget: 'Hatırlanan tarayıcılar kaldırıldı.',
    rotate: 'Kurtarma kodları yenilendi.',
    recover: 'Hesap kurtarma işlemi başlatıldı.',
    addKey: 'Bir geçiş anahtarı eklendi.',
    removeKey: 'Bir geçiş anahtarı kaldırıldı.',
  },
  ja: {
    subject: 'アカウントのセキュリティ設定が変更されました',
    warning:
      '心当たりがない場合は、すぐにパスワードをリセットし、サポートにご連絡ください。',
    remember: 'ブラウザが30日間記憶されるように設定されました。',
    enroll: '認証アプリが設定されました。',
    disable: '2段階認証が無効になりました。',
    forget: '記憶されたブラウザが削除されました。',
    rotate: '復旧コードが新しいものに置き換えられました。',
    recover: 'アカウントの復旧が開始されました。',
    addKey: 'パスキーが追加されました。',
    removeKey: 'パスキーが削除されました。',
  },
  ko: {
    subject: '계정 보안 설정 변경',
    warning:
      '본인이 변경하지 않았다면 즉시 비밀번호를 재설정하고 고객 지원팀에 문의하세요.',
    remember: '브라우저를 30일 동안 기억하도록 설정했습니다.',
    enroll: '인증 앱이 설정되었습니다.',
    disable: '2단계 인증이 해제되었습니다.',
    forget: '기억된 브라우저가 삭제되었습니다.',
    rotate: '복구 코드가 새 코드로 교체되었습니다.',
    recover: '계정 복구가 시작되었습니다.',
    addKey: '패스키가 추가되었습니다.',
    removeKey: '패스키가 삭제되었습니다.',
  },
  sv: {
    subject: 'Kontots säkerhetsinställningar har ändrats',
    warning:
      'Om du inte gjorde ändringen ska du genast återställa lösenordet och kontakta supporten.',
    remember: 'En webbläsare har sparats i 30 dagar.',
    enroll: 'En autentiseringsapp har konfigurerats.',
    disable: 'Tvåstegsverifiering har inaktiverats.',
    forget: 'Sparade webbläsare har tagits bort.',
    rotate: 'Återställningskoderna har bytts ut.',
    recover: 'Kontoåterställning har påbörjats.',
    addKey: 'En nyckel har lagts till för inloggning.',
    removeKey: 'En nyckel för inloggning har tagits bort.',
  },
  da: {
    subject: 'Kontoens sikkerhedsindstillinger er ændret',
    warning:
      'Hvis du ikke foretog denne ændring, skal du straks nulstille din adgangskode og kontakte support.',
    remember: 'En browser er gemt i 30 dage.',
    enroll: 'En godkendelsesapp er blevet konfigureret.',
    disable: 'Totrinsbekræftelse er slået fra.',
    forget: 'Gemte browsere er fjernet.',
    rotate: 'Gendannelseskoderne er udskiftet.',
    recover: 'Kontogendannelse er startet.',
    addKey: 'Der er tilføjet en adgangsnøgle.',
    removeKey: 'En adgangsnøgle er fjernet.',
  },
  nb: {
    subject: 'Sikkerhetsinnstillingene for kontoen er endret',
    warning:
      'Hvis du ikke gjorde denne endringen, må du straks tilbakestille passordet og kontakte brukerstøtte.',
    remember: 'En nettleser er lagret i 30 dager.',
    enroll: 'En autentiseringsapp er konfigurert.',
    disable: 'Totrinnsbekreftelse er slått av.',
    forget: 'Lagrede nettlesere er fjernet.',
    rotate: 'Gjenopprettingskodene er byttet ut.',
    recover: 'Kontogjenoppretting er startet.',
    addKey: 'En passnøkkel er lagt til.',
    removeKey: 'En passnøkkel er fjernet.',
  },
  fi: {
    subject: 'Tilin suojausasetuksia muutettiin',
    warning:
      'Jos et tehnyt tätä muutosta, vaihda salasanasi heti ja ota yhteyttä tukeen.',
    remember: 'Selain tallennettiin 30 päiväksi.',
    enroll: 'Todennussovellus otettiin käyttöön.',
    disable: 'Kaksivaiheinen vahvistus poistettiin käytöstä.',
    forget: 'Tallennetut selaimet poistettiin.',
    rotate: 'Palautuskoodit vaihdettiin uusiin.',
    recover: 'Tilin palautus aloitettiin.',
    addKey: 'Pääsyavain lisättiin.',
    removeKey: 'Pääsyavain poistettiin.',
  },
};
type Copy = (typeof messages)['en'];
const translated: Partial<Record<string, Copy>> = messages;

export function accountSecurityNotice(
  lang: unknown,
  event: Parameters<Notice>[1]
) {
  // A project may offer a language that has no text here. The mark follows the text.
  const wanted = accountMailLocale(lang);
  const locale = Object.hasOwn(messages, wanted) ? wanted : 'en';
  const copy = translated[locale] ?? messages.en;
  if (
    event !== 'remember' &&
    event !== 'enroll' &&
    event !== 'disable' &&
    event !== 'forget' &&
    event !== 'rotate' &&
    event !== 'recover' &&
    event !== 'addKey' &&
    event !== 'removeKey'
  )
    return;
  const detail = copy[event];
  return {
    subject: copy.subject,
    html:
      '<div lang="' +
      locale +
      '"><p>' +
      escapeHtml(detail) +
      '</p><p>' +
      escapeHtml(copy.warning) +
      '</p></div>',
  };
}
