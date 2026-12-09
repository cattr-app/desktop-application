const { app, Notification } = require('electron');
const tracker = require('../base/task-tracker');
const osIntegration = require('../base/os-integration');
const translation = require('../base/translation');

class OsInactivityHandler {

  constructor() {

    this._inactivityResultAccepted = false;

    this._macBounceId = null;

    this._macInactivityNotify = null;

    // Linux: persistent notification shown while proof is pending
    this._linuxInactivityNotify = null;

    tracker.on('activity-proof-request', () => {

      this._inactivityResultAccepted = false;

      osIntegration.windowFocus();

      osIntegration.window.flashFrame(true);

      if (process.platform === 'darwin') {

        if (!this._macInactivityNotify) {

          this._macInactivityNotify = new Notification({
            title: translation.translate('Cattr'),
            body: translation.translate('Are you still working?'),
            silent: false,
            hasReply: false,
            closeButtonText: translation.translate('No'),
            actions: [
              {
                text: translation.translate('Yes'),
                type: 'button',
              },
            ],
          });

          this._macInactivityNotify.on('close', () => {

            if (!this._inactivityResultAccepted) {

              this._inactivityResultAccepted = true;
              tracker.emit('activity-proof-result', false);

            }

          });
          this._macInactivityNotify.on('action', (action, index) => {

            if (index === 0 && !this._inactivityResultAccepted) {

              this._inactivityResultAccepted = true;
              tracker.emit('activity-proof-result', true);

            }

          });

          this._macInactivityNotify.show();

        }

        if (!this._macBounceId && app.dock && app.dock.bounce)
          this._macBounceId = app.dock.bounce('critical');

      } else if (process.platform === 'linux') {

        // On Linux (Wayland or X11), GNOME's focus-stealing prevention means
        // windowFocus() may not bring the app to the foreground.
        // Show a system notification so the user knows to click on the app.
        if (!this._linuxInactivityNotify) {

          this._linuxInactivityNotify = new Notification({
            title: translation.translate('Cattr'),
            body: translation.translate('Are you still working? Click to respond.'),
            silent: false,
            urgency: 'critical',
          });

          // Clicking the notification brings the window to the front where
          // the inactivity modal is already waiting for the user's decision.
          this._linuxInactivityNotify.on('click', () => {

            osIntegration.windowFocus();

          });

          this._linuxInactivityNotify.on('close', () => {

            this._linuxInactivityNotify = null;

          });

          this._linuxInactivityNotify.show();

        }

      }

    });

    tracker.on('activity-proof-result', result => {

      this._inactivityResultAccepted = true;

      osIntegration.window.flashFrame(false);

      if (process.platform === 'darwin') {

        if (this._macInactivityNotify) {

          this._macInactivityNotify.close();
          this._macInactivityNotify = null;

        }

        if (!result) {

          const notify = new Notification({
            title: translation.translate('Cattr'),
            body: translation.translate('Tracker was stopped due to inactivity!'),
            silent: false,
            hasReply: false,
            closeButtonText: translation.translate('Close'),
          });
          notify.show();

        }

        if (this._macBounceId && app.dock && app.dock.cancelBounce) {

          app.dock.cancelBounce(this._macBounceId);
          this._macBounceId = null;

        }

      } else if (process.platform === 'linux') {

        // Dismiss the pending inactivity notification
        if (this._linuxInactivityNotify) {

          this._linuxInactivityNotify.close();
          this._linuxInactivityNotify = null;

        }

        // Show a follow-up notice only when the tracker was actually stopped
        // (result === false means the user did not confirm activity in time)
        if (result === false) {

          const notify = new Notification({
            title: translation.translate('Cattr'),
            body: translation.translate('Tracker was stopped due to inactivity!'),
            silent: false,
          });
          notify.show();

        }

      }

    });

  }

}

module.exports = new OsInactivityHandler();
