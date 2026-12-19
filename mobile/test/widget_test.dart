import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:voice_assistant/controllers/chat_controller.dart';
import 'package:voice_assistant/main.dart';

void main() {
  testWidgets('renders honest offline status and empty state on startup', (
    WidgetTester tester,
  ) async {
    await tester.pumpWidget(const VoiceAssistantApp());

    expect(find.text('Voice Assistant'), findsOneWidget);
    expect(find.byKey(const Key('connection_status_banner')), findsOneWidget);
    expect(find.text('Not configured (offline)'), findsOneWidget);
    expect(find.byKey(const Key('empty_conversation')), findsOneWidget);
    expect(find.byKey(const Key('error_banner')), findsNothing);

    final FilledButton sendButton = tester.widget<FilledButton>(
      find.byKey(const Key('send_button')),
    );
    final OutlinedButton cancelButton = tester.widget<OutlinedButton>(
      find.byKey(const Key('cancel_button')),
    );
    expect(sendButton.onPressed, isNotNull);
    expect(cancelButton.onPressed, isNull);
  });

  testWidgets('shows validation error for blank and oversized input', (
    WidgetTester tester,
  ) async {
    final ChatController controller = ChatController(
      config: const ChatConfig(maxInputLength: 10, maxHistoryLength: 5),
    );
    addTearDown(controller.dispose);

    await tester.pumpWidget(VoiceAssistantApp(controller: controller));

    await tester.enterText(find.byKey(const Key('message_input')), '   ');
    await tester.tap(find.byKey(const Key('send_button')));
    await tester.pump();

    expect(find.text('Message cannot be empty.'), findsOneWidget);
    expect(find.byKey(const Key('empty_conversation')), findsOneWidget);

    await tester.enterText(
      find.byKey(const Key('message_input')),
      '12345678901',
    );
    await tester.tap(find.byKey(const Key('send_button')));
    await tester.pump();

    expect(
      find.text('Message exceeds the 10-character limit (11/10).'),
      findsOneWidget,
    );
    expect(find.byKey(const Key('empty_conversation')), findsOneWidget);
    final TextField field = tester.widget<TextField>(
      find.byKey(const Key('message_input')),
    );
    expect(field.controller?.text, '12345678901');
  });

  testWidgets('appends local user message and shows unconfigured error', (
    WidgetTester tester,
  ) async {
    await tester.pumpWidget(const VoiceAssistantApp());

    await tester.enterText(
      find.byKey(const Key('message_input')),
      'Hello test',
    );
    await tester.tap(find.byKey(const Key('send_button')));
    await tester.pump();

    expect(find.byKey(const Key('empty_conversation')), findsNothing);
    expect(find.text('Hello test'), findsOneWidget);
    expect(find.text('You (local only)'), findsOneWidget);
    expect(find.byKey(const Key('error_banner')), findsOneWidget);
    expect(find.textContaining('auth_not_configured'), findsWidgets);
    expect(
      find.descendant(
        of: find.byKey(const Key('connection_status_banner')),
        matching: find.text('Model provider not configured'),
      ),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const Key('dismiss_error_button')));
    await tester.pump();

    expect(find.byKey(const Key('error_banner')), findsNothing);
    expect(find.text('Not configured (offline)'), findsOneWidget);
  });

  testWidgets('disables send during pending turn and supports cancel', (
    WidgetTester tester,
  ) async {
    final Completer<void> gate = Completer<void>();
    final ChatController controller = ChatController(
      pendingSubmitGate: (_) => gate.future,
    );
    addTearDown(controller.dispose);

    await tester.pumpWidget(VoiceAssistantApp(controller: controller));

    await tester.enterText(
      find.byKey(const Key('message_input')),
      'Pending message',
    );
    await tester.tap(find.byKey(const Key('send_button')));
    await tester.pump();

    final FilledButton sendWhilePending = tester.widget<FilledButton>(
      find.byKey(const Key('send_button')),
    );
    final OutlinedButton cancelWhilePending = tester.widget<OutlinedButton>(
      find.byKey(const Key('cancel_button')),
    );
    expect(sendWhilePending.onPressed, isNull);
    expect(cancelWhilePending.onPressed, isNotNull);

    // Duplicate controller submit while pending is ignored.
    expect(controller.submit('Duplicate'), isFalse);
    await tester.pump();
    expect(find.text('Duplicate'), findsNothing);

    await tester.tap(find.byKey(const Key('cancel_button')));
    await tester.pump();

    expect(find.text('Request cancelled'), findsOneWidget);
    expect(find.byKey(const Key('error_banner')), findsNothing);

    gate.complete();
    await tester.pump();

    expect(find.text('Request cancelled'), findsOneWidget);
    expect(find.byKey(const Key('error_banner')), findsNothing);
  });

  testWidgets('shows truncation notice and clears local history', (
    WidgetTester tester,
  ) async {
    final ChatController controller = ChatController(
      config: const ChatConfig(maxInputLength: 100, maxHistoryLength: 2),
    );
    addTearDown(controller.dispose);

    await tester.pumpWidget(VoiceAssistantApp(controller: controller));

    for (final String text in <String>['First', 'Second', 'Third']) {
      controller.submit(text);
    }
    await tester.pump();

    expect(find.byKey(const Key('truncation_banner')), findsOneWidget);
    expect(
      find.text('Local history limit reached (2 messages). Dropped 1 oldest.'),
      findsOneWidget,
    );
    expect(find.text('First'), findsNothing);
    expect(find.text('Second'), findsOneWidget);
    expect(find.text('Third'), findsOneWidget);

    await tester.tap(find.byKey(const Key('clear_history_button')));
    await tester.pump();

    expect(find.byKey(const Key('empty_conversation')), findsOneWidget);
    expect(find.byKey(const Key('truncation_banner')), findsNothing);
  });
}
