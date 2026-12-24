/**
 * "Unsubscribe", "stop writing to me" and "remove me" in the other languages our leads may answer
 * in (`stopRequest`). Only wordings that can hardly mean anything else: Swedish "sluta" is also in
 * "I can't stop watching", so it counts before "mejla", or as the whole message. The model or a
 * founder reads what is missing here.
 *
 * Written as people type them, with `(a|b)`, `?` and `{0,2}`. Accents and case are folded away on
 * both sides, so "desabonner" is found too. A hyphen is a space, and an apostrophe is nothing.
 */
export interface StopWords {
  /** Ask it wherever they stand. */
  phrases: readonly string[];
  /** Ask it only when they are all that was written. */
  alone?: readonly string[];
  /** What turns the request around, right before it: "don't", "I don't want to". */
  not?: string;
  /** The same, right after it. */
  notBefore?: string;
  /** Written without spaces between words. */
  unspaced?: boolean;
}

// prettier-ignore
export const STOP_ELSEWHERE: Readonly<Record<string, StopWords>> = {
  swedish: {
    phrases: [
      'avregistrera', 'avregistrering', 'avprenumerera', 'avprenumerering', 'avanmäl', 'avanmäla',
      'avanmälan', '(avsluta|säg upp|stoppa) (min |mitt )?(prenumeration|prenumerationen)',
      '(ta|plocka) bort (mig|oss)', 'stryk mig',
      'ta bort min (e post|epost|mail|mejl|adress|e postadress|epostadress|mejladress|mailadress)',
      'sluta (att )?(mejla|maila|skicka|skriva|kontakta|spamma|störa|höra av er)',
      '(inga|inte) fler (mejl|mail|mejlen|mailen|utskick|meddelanden)',
      'skicka inte (fler|mer|mig)', 'skicka inga', 'kontakta mig inte', 'mejla mig inte',
      'maila mig inte', 'skriv inte till mig',
      'vill inte (längre )?(ha|få) (fler |era |dessa |de här |några |mer ){0,3}(mejl|mail|mejlen|mailen|utskick|meddelanden)',
      'lämna mig i ?fred',
    ],
    alone: ['sluta', 'stoppa', 'avsluta', 'ta bort'],
    not: '(?<!(kan|kunde|går|gick|lyckas|lyckades) ([^ ]+ ){0,2})(inte|ej|aldrig|utan att) (att |mig |ni |du ){0,2}',
  },
  norwegian: {
    phrases: [
      'avmeld', 'avmelde', 'avmelding', 'melde? (meg|oss) av', 'meg av listen',
      '(avslutt|stopp|si opp) abonnementet', '(fjern|slett) (meg|oss)',
      '(fjern|slett) min (e post|epost|mail|adresse|e postadresse|epostadresse|mailadresse)',
      'slutt (å|med å) (sende|skrive|maile|kontakte|spamme)', 'ikke send (meg )?(flere|mer)',
      'ingen flere (e poster|eposter|mailer|meldinger)', 'ikke kontakt meg', 'la meg være i fred',
    ],
    alone: ['slutt', 'fjern', 'stans'],
    not: '(?<!(kan|kunne|klarer|går) ([^ ]+ ){0,2})(ikke|aldri|uten) (å ){0,1}',
  },
  danish: {
    phrases: [
      'afmeld', 'afmelde', 'afmelding', 'frameld', 'framelde', 'framelding', 'melde? (mig|os) (af|fra)',
      '(fjern|slet) (mig|os)', '(fjern|slet) min (e mail|email|mail|adresse|e mailadresse|mailadresse)',
      'hold op med at (sende|skrive|maile|kontakte|spamme)',
      '(ikke|ingen) flere (e mails|emails|mails|beskeder)', 'kontakt mig ikke', 'ikke kontakte mig',
      'lad mig være i fred',
    ],
    alone: ['hold op', 'fjern', 'slet'],
    not: '(?<!(kan|kunne) ([^ ]+ ){0,2})(ikke|aldrig|uden) (at ){0,1}',
  },
  finnish: {
    phrases: [
      '(peru|peruuta|perukaa|peruuttakaa|perun|peruutan|lopeta|lopettakaa) (uutiskirjeen )?(tilaus|tilauksen|tilaukseni)',
      '(poista|poistakaa) (minut|sähköpostini|osoitteeni|sähköpostiosoitteeni|tietoni)',
      'älkää (enää )?(lähettäkö|laittako|ottako yhteyttä)', 'älä (enää )?(lähetä|laita|ota yhteyttä)',
      'ei enää (viestejä|sähköposteja|sähköpostia)',
      'en halua (enää |lisää |näitä |teidän ){0,3}(sähköposteja|sähköpostia|viestejä|viestejänne|postia)',
    ],
    alone: ['lopeta', 'lopettakaa', 'seis', 'poista', 'peru'],
  },
  german: {
    phrases: [
      'abmelden', 'abmeldung', 'abbestellen', 'abbestellung', 'austragen',
      '(melde|meldet|melden sie) (mich|uns) (bitte )?(ab|vom)',
      '(trag|trage|tragt|tragen sie) (mich|uns) (bitte )?aus',
      '(nimm|nehmt|nehmen sie) (mich|uns) (bitte )?(aus|von)',
      '(entferne|entfernt|entfernen sie|lösche|löscht|löschen sie|loesche|loescht|loeschen sie|streicht|streichen sie) (bitte )?(mich|uns|(meine|diese) (e mail|email|mail|daten|adresse|e mail adresse|e mailadresse|emailadresse|mailadresse))',
      '(aus|von) (dem|eurem|ihrem|deinem|diesem|der|eurer|ihrer|deiner|dieser) ((e )?mail)?(verteiler|mailingliste|liste)',
      'keine (weiteren |weitere )?(e mails|emails|mails|nachrichten|newsletter) (mehr|erhalten|bekommen|von (ihnen|euch|dir))',
      'keine (weiteren|weitere) (e mails|emails|mails|nachrichten|newsletter)',
      '(hör|hört|hören sie|hoer|hoert|hoeren sie) (bitte |endlich |damit ){0,2}auf',
      '(schreib|schreibt|schreiben sie) mir (bitte )?(nicht|nie)( mehr| wieder)',
      '(kontaktiere|kontaktiert|kontaktieren sie) mich (bitte )?(nicht|nie)',
      'nicht (mehr|wieder|länger) (kontaktieren|anschreiben|schreiben)', '(lasst|lass|lassen sie) mich in ruhe',
    ],
    alone: ['aufhören', 'aufhoeren', 'schluss', 'schluss damit', 'löschen', 'entfernen'],
    not: '(?<!(kann|konnte|können|könnte|lässt) ([^ ]+ ){0,3})(nicht|nie|niemals|ohne) (mich |uns |zu ){0,2}',
  },
  dutch: {
    phrases: [
      'afmelden', 'afmelding', 'uitschrijven', 'uitschrijving',
      '(schrijf|meld|haal) (mij|me|ons) (alsjeblieft |aub )?(uit|af|eraf|van)', 'verwijder (mij|me|ons)',
      'verwijder mijn (e mail|email|mail|adres|e mailadres|emailadres|mailadres|gegevens)',
      '(abonnement|nieuwsbrief|inschrijving) (opzeggen|stopzetten)', 'geen (e mails?|emails?|mails?|berichten) meer',
      'niet meer (mailen|e mailen|contacteren|benaderen)', '(hou|houd) op met (het )?(mailen|sturen|spammen|schrijven)',
      '(mail|contacteer|benader) (mij|me|ons) niet', 'laat (mij|me) met rust',
    ],
    alone: ['ophouden', 'opzeggen', 'stoppen', 'verwijderen', 'hou op'],
    not: '(?<!(kan|kon|lukt|kunnen) ([^ ]+ ){0,3})(niet|nooit|zonder) (mij |me |te ){0,2}',
  },
  french: {
    phrases: [
      'désabonner', 'désabonnez', 'désabonne', 'désabonnement', 'désinscrire', 'désinscrivez', 'désinscris',
      'désinscription', '(retirez|retire|supprimez|supprime|enlevez|enlève|effacez|rayez) (moi|nous)',
      '(retirer|retirez|supprimer|supprimez|enlever|enlevez|effacer|effacez) (mon|mes|cette|cet) (adresse|e mail|email|mail|courriel|nom|coordonnées|données)',
      '(arrêtez|arrête|arrêter|cessez|cesse) de (me |nous )?(menvoyer|envoyer|mécrire|écrire|contacter|harceler|spammer|solliciter|déranger|importuner|membêter)',
      '(arrêtez|arrête|cessez|stop) (avec |à |aux |les |vos |ces |tous ){1,2}(e mails?|emails?|mails?|messages?|spams?|envois?|courriels?)',
      '(veux|veut|voulons|souhaite|souhaitons|désire|ne) plus (recevoir|être (contacté|contactée)|de vos (e mails|emails|mails|messages|courriels))',
      'ne (menvoyez|menvoie|mécrivez|mécris) (plus|pas)', 'ne me (contactez|contacte|dérangez) (plus|pas)',
      'laissez moi tranquille',
    ],
    alone: ['arrêtez', 'arrêter', 'arrête', 'assez', 'ça suffit', 'supprimer', 'retirer'],
    not: '(ne (me |nous |veux |voulons |souhaite |vais |compte ){1,3}|(veux|souhaite|vais|compte) pas |ne (veux|voulons|souhaite|vais|compte) pas |sans )(me |nous )?',
  },
  spanish: {
    phrases: [
      '(dar|darme|dame|dadme|denme|deme|darse|darnos|doy|dando|date|den) (me )?de baja', '(quiero|solicito|pido) (la |mi )?baja',
      'desuscribir', 'desuscribirme', 'desuscríbanme', 'desuscríbeme', 'desuscríbame', 'desuscripción',
      '(cancelar|cancela|cancelen|cancele|anular|anulen|anule) (mi |la |esta )?(suscripción|subscripción|inscripción)',
      '(eliminar|elimina|eliminen|elimine|borrar|borra|borren|borre|quitar|quiten|quite|retiren|retire|saquen|saque) (mi|mis|este|esta) (correo|email|e mail|mail|dirección|datos|nombre)',
      '(elimínenme|elimíneme|elimíname|bórrenme|bórrame|bórreme|quítenme|quítame|quíteme|sáquenme|sácame|sáqueme|sacarme|quitarme|eliminarme|borrarme)( de)?',
      'no (quiero|deseo|queremos) (volver a )?(recibir|más (correos|mails|emails|mensajes))',
      'no me (escriban|escribas|escriba|envíen|envíes|envíe|manden|mandes|mande|contacten|contactes|contacte)',
      '(dejen|deja|deje|dejad|paren|pare) de (escribirme|enviarme|mandarme|molestarme|contactarme|enviar|mandar|molestar|escribir)',
      'no más (correos|mails|emails|mensajes)', '(déjenme|déjame|déjeme) en paz',
    ],
    alone: ['baja', 'basta', 'parar', 'paren', 'eliminar', 'cancelar'],
    not: '(no|nunca|sin) (me |nos |quiero |queremos |quisiera |voy a |vamos a |pienso |deseo |hace falta |necesito |es necesario ){0,4}',
  },
  portuguese: {
    phrases: [
      'descadastrar', 'descadastre', 'descadastrem', 'descadastro', 'descadastramento',
      '(cancelar|cancele|cancelem|cancela|anular) (a |minha |a minha )?(inscrição|assinatura|subscrição)',
      '(remover|remova|removam|excluir|exclua|excluam|apagar|apague|apaguem|retirar|retire|retirem|tirar|tire|tirem) (o |a |os )?(meu|minha|meus|este|esse) (e mail|email|mail|endereço|nome|contato|contacto|dados)',
      'me (remova|removam|remover|tire|tirem|tirar|exclua|excluam|excluir|retire|retirem) (da|dessa|desta|de|do)',
      '(remova|removam|tire|tirem|retire|retirem|exclua|excluam) me', 'sair (da|dessa|desta) lista',
      '(pare|parem|deixe|deixem) de (me )?(enviar|mandar|escrever|contatar|contactar|incomodar|enviar me|mandar me)',
      'não (quero|queremos|desejo) (mais )?receber', 'não quero mais (e mails|emails|mails|mensagens)',
      'não me (envie|enviem|mande|mandem|escreva|escrevam|contate|contatem|contacte|contactem)', 'me (deixe|deixem) em paz',
    ],
    alone: ['parar', 'pare', 'parem', 'chega', 'sair', 'remover', 'cancelar'],
    not: '(não|nunca|sem) (me |nos |quero |queremos |vou |pretendo |desejo |preciso |precisa |é necessário ){0,4}',
  },
  italian: {
    phrases: [
      'disiscrivermi', 'disiscrivetemi', 'disiscrivimi', 'disiscrivere', 'disiscrizione',
      'cancellatemi', 'cancellami', 'cancellarmi', '(rimuovetemi|rimuovimi|rimuovermi|toglietemi|toglimi|togliermi|eliminatemi|eliminami)',
      '(cancellare|cancellate|cancella|eliminare|eliminate|elimina|rimuovere|rimuovete|rimuovi|togliere|togliete|togli) (il mio|la mia|i miei|questo|questa) (e mail|email|mail|indirizzo|nome|dati|iscrizione|contatto)',
      '(annullare|annulla|annullate|cancellare|cancella|cancellate) l ?iscrizione',
      'non (voglio|vogliamo|desidero) (più )?(ricevere|essere (contattato|contattata))', 'non voglio più (email|mail|e mail)',
      'non (contattatemi|scrivetemi|inviatemi|mandatemi)', '(smettetela|smettete|smettila|smetti) di (scrivermi|mandarmi|inviarmi|contattarmi|disturbarmi)',
      '(lasciatemi|lasciami) in pace',
    ],
    alone: ['basta', 'smettetela', 'smettila', 'cancellare'],
    not: '(non|senza) (mi |voglio |vogliamo |intendo |desidero |serve |ho intenzione di ){0,3}',
  },
  polish: {
    phrases: [
      '(wypisz|wypiszcie|wypisać|wypisanie|wykreśl|wykreślcie|wykreślić|wyrejestruj|wyrejestrujcie|wyrejestrować) (mnie|nas|się)',
      'wypisuję się', 'proszę o (usunięcie|wypisanie|wykreślenie)', '(usuń|usuńcie|usunąć) (mnie|nas|mój (adres|e mail|email|mail)|moje dane)',
      'rezygnuję z (subskrypcji|newslettera|otrzymywania)', '(anuluj|anulować|anulujcie) (moją )?subskrypcję',
      '(przestań|przestańcie) (do mnie |mi )?(pisać|wysyłać|spamować)', 'nie (wysyłaj|wysyłajcie|przysyłajcie|przysyłaj|piszcie|pisz)( do mnie| mi| więcej| już)',
      'proszę (już |więcej )?nie (wysyłać|pisać|przysyłać|kontaktować)', 'nie (chcę|życzę sobie) (już |więcej ){0,2}(otrzymywać|dostawać|maili|wiadomości|waszych maili)',
    ],
    alone: ['przestań', 'przestańcie', 'dość', 'koniec', 'wypisz', 'usuń'],
    not: '(nie|bez) (chcę |zamierzam |musicie |musisz |trzeba ){0,2}',
  },
  russian: {
    phrases: [
      'отписаться', 'отпишите', 'отпиши', 'отписать', 'отписка', 'отписываюсь',
      '(удалите|удали|уберите|убери|исключите|вычеркните) (меня|нас|мой (адрес|email|мейл|имейл)|мою (почту|запись)|мои данные)',
      'не (пишите|пиши|присылайте|присылай|отправляйте|шлите)( мне| больше| сюда)',
      '(прекратите|перестаньте|хватит) (мне |сюда )?(писать|слать|присылать|отправлять|спамить|рассылку|спам)',
      'больше не (пишите|присылайте|отправляйте|шлите)', 'не (хочу|желаю) (больше )?получать',
    ],
    alone: ['стоп', 'хватит', 'прекратите', 'перестаньте'],
    not: '(не|никогда) (хочу |буду |собираюсь |надо |нужно ){0,2}',
  },
  ukrainian: {
    phrases: [
      'відписатися', 'відписатись', 'відпишіть', 'відписка', 'відписуюсь',
      '(видаліть|приберіть|вилучіть) (мене|нас|мою (пошту|адресу)|мої дані)', 'не (пишіть|надсилайте|присилайте|шліть)( мені| більше)',
      '(припиніть|перестаньте|досить) (мені )?(писати|слати|надсилати|спамити|розсилку|спам)', 'не (хочу|бажаю) (більше )?отримувати',
    ],
    alone: ['стоп', 'досить', 'припиніть', 'годі'],
    not: '(не|ніколи) (хочу |буду |збираюсь |треба |потрібно ){0,2}',
  },
  turkish: {
    phrases: [
      'abonelikten (çık|çıkmak|çıkar|çıkarın|ayrılmak)', '(aboneliğimi|aboneliği|abonelik|üyeliğimi) (iptal|sil|silin|iptali|sonlandır|sonlandırın)',
      '(listeden|listenizden|listesinden) (çıkar|çıkarın|çıkarınız|çıkmak|sil|silin)', 'beni (silin|çıkarın|çıkarınız)',
      '(mail|e posta|eposta|mesaj|e mail|email) (atmayın|göndermeyin|yollamayın)', '(mail|e posta|eposta|mesaj|e mail|email) (almak )?istemiyorum',
      'bir daha (yazmayın|mail atmayın|göndermeyin)', 'rahatsız etmeyin',
    ],
    alone: ['durdur', 'durdurun', 'yeter', 'iptal'],
  },
  japanese: {
    phrases: [
      '配信(を)?(停止|解除|止め)', '購読(を)?(停止|解除|やめ)', '登録(を)?(解除|削除)', '退会', 'メール(を|は)?(送らない|送信しない|止め|停止|不要)',
      '送らないで', '送信しないで', '連絡しないで', 'リストから(削除|外し|除外)', 'アドレスを削除',
    ],
    alone: ['停止', '解除', 'やめて', 'やめてください', '削除', '不要'],
    notBefore: '(は|を|も)?(しない|しません|したくな|する(つもり|気)は)',
    unspaced: true,
  },
  chinese: {
    phrases: [
      '退订', '退訂', '取消订阅', '取消訂閱', '(不要|别|別)再?(给我|給我|向我)?(发|發|寄|联系|聯繫|聯絡|打扰|打擾)', '停止(发送|發送|联系|聯繫|聯絡|寄送)',
      '(请|請)勿再?(给我|給我|向我)?(发|發|联系|聯繫|聯絡|打扰|打擾|寄)', '(把|将|將)我从?從?.{0,12}(移除|删除|刪除|去掉)', '(删除|刪除|移除)我(?!的)',
      '(删除|刪除)我的(邮箱|郵箱|信箱|邮件|郵件|地址|信息|资料|資料)', '不想再?(收到|接收)', '拒收',
    ],
    alone: ['停止', '取消', '不要', 'td'],
    not: '(不要|不想|不会|不會|别|別)',
    unspaced: true,
  },
  korean: {
    phrases: [
      '수신(을)? ?거부', '구독(을)? ?(취소|해지)', '(메일|이메일|연락)(을|은|도)? ?그만', '보내지 ?(마|말)', '그만 ?보내', '연락 ?하지 ?(마|말)',
      '(명단|목록|리스트)에서 ?(빼|제외|삭제)', '(이메일|메일|주소|정보)(를|을)? ?삭제',
    ],
    alone: ['그만', '중지', '거부', '취소', '그만하세요'],
    notBefore: ' ?(안|하지 ?(마|말|않)|하고 ?싶지)',
    unspaced: true,
  },
  // The word for "unsubscribe" itself, or "remove me", where more would be guessing.
  others: {
    phrases: [
      'odhlásit', 'odhlaste mě', 'zrušit odběr', 'odhlásiť', 'odhláste ma', 'zrušiť odber', 'leiratkozás', 'leiratkozom', 'leiratkozni', 'leiratkoznék',
      'iratkoztassanak le', 'dezabonare', 'dezabonez', 'dezabonați mă', 'dezabonează mă', 'ștergeți mă', 'διαγραφή', 'απεγγραφή', 'διαγράψτε με',
      'إلغاء (الاشتراك|اشتراكي)', '(הסירו|תסירו|הסר|להסיר) אותי', 'अनसब्सक्राइब', 'सदस्यता (समाप्त|रद्द)', 'hủy đăng ký', 'huỷ đăng ký',
      'berhenti (berlangganan|langganan)', 'nyahlanggan',
    ],
    alone: ['přestaňte', 'dost', 'prestaňte', 'elég', 'στοπ', 'σταματήστε', 'توقف', 'توقفوا', 'הסר', 'dừng lại', 'berhenti'],
    not: '(nechci se|nechcem sa|nem akarok|nu vreau să mă|nu mă|δεν θέλω|لا اريد|לא רוצה|không muốn|tidak ingin|tidak mau|jangan)( [^ ]+)? ',
  },
  thai: {
    phrases: ['ยกเลิกการ(สมัคร|รับ)', 'ยกเลิกรับ', '(หยุด|เลิก)ส่ง', 'อย่าส่ง'],
    alone: ['หยุด', 'ยกเลิก'],
    not: 'ไม่(ต้องการ|อยาก)?',
    unspaced: true,
  },
};

/** "Please", "thank you" and "hello" beside a request that is one word. */
// prettier-ignore
export const POLITE_ELSEWHERE: readonly string[] = [
  'tack', 'snälla', 'vänligen', 'hej', 'takk', 'vennligst', 'tak', 'venligst', 'kiitos', 'bitte', 'danke', 'hallo',
  'alstublieft', 'alsjeblieft', 'aub', 'bedankt', 'graag', 'merci', 'svp', 'stp', 'sil vous plaît', 'sil te plaît', 'bonjour',
  'por favor', 'gracias', 'hola', 'obrigado', 'obrigada', 'olá', 'per favore', 'grazie', 'ciao', 'proszę', 'dziękuję',
  'пожалуйста', 'спасибо', 'будь ласка', 'дякую', 'lütfen', 'teşekkürler', 'お願いします', 'ください', '请', '請', '谢谢', '謝謝',
  '감사합니다', '부탁드립니다', 'prosím', 'kérem', 'vă rog', 'παρακαλώ', 'من فضلك', 'בבקשה', 'xin', 'tolong', 'mohon', 'ครับ', 'ค่ะ',
];
