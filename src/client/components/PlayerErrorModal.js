import PropTypes from 'prop-types';
import { connect } from 'react-redux';
import i18n from '@client/translations';
import Modal from '@client/components/Modal';
import { clearError } from '@client/store/player';

function PlayerErrorModal(props) {
    const { videoError, subtitleError, onClose } = props;

    if (!videoError && !subtitleError) {
        return null;
    }

    if (videoError) {
        return (
            <Modal>
                <h4 className="title">{i18n.t('player.error.video_title')}</h4>
                <p className="message">{i18n.t('player.error.video_content', { name: videoError.label })}</p>
                {videoError.message ? <p className="message error-detail">{videoError.message}</p> : null}
                <button className="action" onClick={() => onClose('video')}>
                    {i18n.t('player.error.ok')}
                </button>
            </Modal>
        );
    }

    return (
        <Modal>
            <h4 className="title">{i18n.t('player.error.subtitle_title')}</h4>
            <p className="message">{i18n.t('player.error.subtitle_content', { name: subtitleError.label })}</p>
            {subtitleError.message ? <p className="message error-detail">{subtitleError.message}</p> : null}
            <button className="action" onClick={() => onClose('subtitle')}>
                {i18n.t('player.error.ok')}
            </button>
        </Modal>
    );
}

PlayerErrorModal.propTypes = {
    videoError: PropTypes.shape({
        label: PropTypes.string,
        message: PropTypes.string,
    }),
    subtitleError: PropTypes.shape({
        label: PropTypes.string,
        message: PropTypes.string,
    }),
    onClose: PropTypes.func.isRequired,
};

PlayerErrorModal.defaultProps = {
    videoError: null,
    subtitleError: null,
};

export default connect(
    state => ({
        videoError: state.player.videoError,
        subtitleError: state.player.subtitleError,
    }),
    dispatch => ({
        onClose: kind => dispatch(clearError(kind)),
    })
)(PlayerErrorModal);
